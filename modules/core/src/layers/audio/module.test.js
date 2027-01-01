/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * That a sound a program plays actually leaves the machine.
 *
 * The seam and the mixer are each tested beside themselves, and both passed
 * while nothing was audible: DirectSound never opened a track, so every cursor
 * advanced, every notification fired, and no sample ever reached the ring. This
 * is the join, and it is the only place that failure was visible.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audioModule } from './module.js';
import { DSBPLAY_LOOPING } from './dsound/buffers.js';
import {
    RATE as SLOT_RATE, KIND, KIND_DMA, BASE, LENGTH, PLAY, LOOPING,
    POSITION, SEEK, SEEK_TO, SOUGHT, ENDED, TABLE_BYTES, SLOTS, STARVED_BLOCKS,
    BLOCKS, tableViews,
    ARENA_STEP, RINGS_STEP, ARENA_UNIT,
} from './output/table.js';
import { mixBlock, mixSlot, playedIn, roomIn, soundRun } from './output/sound.fixture.js';
import {
    WAVEFORMATEX, DSBUFFERDESC, DS_OK, IID_IDirectSoundNotify,
} from './dsound/seam.js';
import { withPointers } from '../memory/pointers.fixture.js';
import { createMemory } from '@bottlify/cellar';
import { testWin32 } from './win32.fixture.js';
import { decodeLayer3Frame } from './asi/layer3.fixture.js';
import { LAYER3_STATE_BYTES } from './asi/layer3.js';
import { makeStream } from './asi/layer3-frames.fixture.js';
import { argBytesOf } from '../../system/signature.js';
import { copyOf } from '../../system/seqlock-copy.js';
import { liesIn } from '../../system/buffer-now.js';

/**
 * A run's memory with room for one sound output (its table and arena, 21 MiB)
 * and no more: a machine of its own, gone with it, so a file of machines holds
 * no output each.
 */
const oneOutputRun = ()=>createMemory({ memory: { hot: 32 << 20 }, threads: 4 });

/** The runs of whole pages placed in `run`: the steps of an output's two arenas. @param {any} run */
const placed = run=>run.figures().places.runs;

/**
 * A slot's words as they stand: the engine's and the device's.
 *
 * @param {Uint8Array} table @param {number} slot
 */
function slotWords(table, slot){
    const { engine, device } = tableViews(table).slots[slot];
    return { engine: copyOf(engine).look(), device: copyOf(device).look() };
}

/** Playing: a Play the engine gave that the device has not ended. @param {ReturnType<typeof slotWords>} words */
const isPlaying = ({ engine, device })=>engine[PLAY] !== 0 && device[ENDED] !== engine[PLAY];

/** The cursor: a move the device has not made yet, or the device's. @param {ReturnType<typeof slotWords>} words */
const cursorOf = ({ engine, device })=>(engine[SEEK] !== device[SOUGHT] ? engine[SEEK_TO]
    : device[POSITION]);

/**
 * One block of slot 0 as the device plays it, made afresh, as a worklet
 * connected now would.
 *
 * @param {any} run @param {Uint8Array} table @param {Float32Array} block @param {number} frames
 */
function playSlot(run, table, block, frames){
    const played = playedIn(table, run);
    return mixSlot(played, 0, block, frames);
}

/** DSBCAPS_CTRLFREQUENCY, CTRLPAN and CTRLVOLUME together. */
const DSBCAPS_CTRLDEFAULT = 0x000000e0;
const DSBCAPS_CTRLPOSITIONNOTIFY = 0x00000100;

const FORMAT_AT = 0x100;
const DESC_AT = 0x200;
const OUT_AT = 0x300;

/** 22050 Hz, stereo, 16-bit. */
const RATE = 22050;
const CHANNELS = 2;
const BITS = 16;
const BUFFER_BYTES = RATE * CHANNELS * (BITS / 8); // one second

/**
 * The module, wired the way the assembling caller wires it, over flat memory.
 *
 * The publisher is the smallest thing that answers: it keeps the method list
 * each interface was described with, so a test can call a slot by name the way
 * the guest calls it by index.
 */
function fixture(){
    // Room for forty one-second buffers side by side: a session's worth.
    const bytes = new Uint8Array(0x800000);
    const view = new DataView(bytes.buffer);
    let ms = 1000;
    /** @type {Map<number, { object: any, methods: any[] }>} */
    const byPointer = new Map();
    let nextPointer = 0x10000;

    const memory = withPointers({
        /** @param {number} address @param {number} length */
        readBytes: (address, length)=>bytes.subarray(address, address + length),
        /** @param {number} address @param {number} length */
        window: (address, length)=>bytes.subarray(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writeBytes: (address, data)=>bytes.set(data, address),
    });

    return {
        bytes,
        view,
        memory,
        advance: (/** @type {number} */ by)=>{
            ms += by;
        },
        config: {
            now: ()=>ms,
            sampleRate: 48000,
            // A build with a device on the other end of the ring, which is what
            // every test here is about. Without one there is nothing to hear
            // and nothing to read out for.
            drained: true,
            /** @param {any} object @param {string} id */
            publishInterface(object, id){
                const record = object.interfaceFor(id);
                if (!record)
                {
                    return 0;
                }
                const pointer = nextPointer;
                nextPointer += 4;
                byPointer.set(pointer, { object, methods: record.methods });
                return pointer;
            },
        },
        /**
         * The object behind a published pointer, so a test can ask it for a
         * second interface the way the bridge does.
         *
         * @param {number} pointer
         */
        objectAt(pointer){
            return byPointer.get(pointer)?.object;
        },
        /** @param {number} pointer @param {string} name @param {number[]} args */
        call(pointer, name, args = []){
            const entry = byPointer.get(pointer);
            assert.ok(entry, `nothing published at ${pointer}`);
            const method = entry.methods.find((/** @type {any} */ m)=>m.name === name);
            assert.ok(method?.invoke, `${name} is not implemented`);
            return method.invoke(entry.object, args) | 0;
        },
    };
}

/**
 * A module with one playing sound buffer full of something to hear.
 *
 * @param {{ silent?: boolean, drained?: boolean, memory?: any, run?: any,
 *     divergence?: (api: string, detail: string) => void }} [options]
 *     `run`: the run's memory the module is given (one of its own if none)
 */
async function playing({ silent = false, drained = true, memory, run: given, divergence } = {}){
    const f = fixture();
    const run = given ?? await oneOutputRun();
    /** @type {number[]} */
    const signalled = [];
    const api = await audioModule.create({
        ...f.config,
        drained,
        memory,
        run,
        ...(divergence ? { divergence } : {}),
        /** @param {number} handle */
        signal: handle=>signalled.push(handle),
    }, {
        requireApi: (/** @type {string} */ name)=>{
            if (name === 'bridge')
            {
                // The route into guest code. Nothing here calls one, but the
                // module asks for it the way the registry always binds it.
                return { callGuest: async()=>0 };
            }
            if (name === 'win32')
            {
                return testWin32();
            }
            assert.equal(name, 'memory');
            return f.memory;
        },
        provide: ()=>{},
    });

    f.view.setUint16(FORMAT_AT + WAVEFORMATEX.wFormatTag, 1, true);
    f.view.setUint16(FORMAT_AT + WAVEFORMATEX.nChannels, CHANNELS, true);
    f.view.setUint32(FORMAT_AT + WAVEFORMATEX.nSamplesPerSec, RATE, true);
    f.view.setUint16(FORMAT_AT + WAVEFORMATEX.wBitsPerSample, BITS, true);
    f.view.setUint16(FORMAT_AT + WAVEFORMATEX.nBlockAlign, CHANNELS * BITS / 8, true);
    f.view.setUint32(FORMAT_AT + WAVEFORMATEX.nAvgBytesPerSec, RATE * CHANNELS * BITS / 8, true);
    f.view.setUint32(DESC_AT + DSBUFFERDESC.dwSize, DSBUFFERDESC.SIZE, true);
    // The controls a program of this era asks for, and the positions it waits on.
    f.view.setUint32(DESC_AT + DSBUFFERDESC.dwFlags,
        DSBCAPS_CTRLDEFAULT | DSBCAPS_CTRLPOSITIONNOTIFY, true);
    f.view.setUint32(DESC_AT + DSBUFFERDESC.dwBufferBytes, BUFFER_BYTES, true);
    f.view.setUint32(DESC_AT + DSBUFFERDESC.lpwfxFormat, FORMAT_AT, true);

    const dsound = api.libraries()['DSOUND.dll'];
    assert.equal(dsound.DirectSoundCreate.handler([0, OUT_AT, 0]), DS_OK);
    const root = f.view.getUint32(OUT_AT, true);
    assert.equal(f.call(root, 'CreateSoundBuffer', [DESC_AT, OUT_AT + 4, 0]), DS_OK);
    const buffer = f.view.getUint32(OUT_AT + 4, true);

    // Something other than silence in the buffer's own bytes: a mixer that read
    // the wrong address would find zeroes and produce a block that is
    // indistinguishable from a correct one nobody can hear.
    const [held] = api.buffers();
    if (!silent)
    {
        f.bytes.fill(0x40, held.address, held.address + BUFFER_BYTES);
    }
    return { ...f, api, root, buffer, held, signalled, run };
}

/**
 * The lengths of the voices the device plays now, from the table it reads.
 *
 * @param {{ api: any }} f
 */
function playingVoices(f){
    const table = f.api.output().table;
    /** @type {number[]} */
    const lengths = [];
    for (let slot = 0; slot < SLOTS; slot++)
    {
        const words = slotWords(table, slot);
        if (words.engine[KIND] === KIND_DMA && isPlaying(words))
        {
            lengths.push(words.engine[LENGTH]);
        }
    }
    return lengths;
}

/**
 * The device reading the table for `ms` milliseconds, as the worklet does on
 * the audio thread: the cursors move where it reads.
 *
 * @param {{ api: any, run: any }} f @param {number} ms
 */
function deviceReads(f, ms){
    const table = f.api.output().table;
    const outputRate = f.api.output().sampleRate;
    const played = playedIn(table, f.run);
    const block = new Float32Array(128 * 2);
    for (let at = 0; at < Math.ceil(outputRate * ms / 1000 / 128); at++)
    {
        mixBlock(played, block, 128);
    }
}

test('the sound output is placed in the run\'s memory: its table and its arena\'s spans, written'
    + ' in place, given back when the output closes', async()=>{
    const run = await oneOutputRun();
    const f = await playing({ run });
    const output = f.api.output();
    const { table } = output.memory;
    assert.deepEqual(Object.keys(output.memory), ['table'],
        'what crosses to a worker: the table alone');
    assert.ok(table instanceof Uint8Array, 'a view of memory, not a buffer of its own');
    assert.equal(table.byteLength, TABLE_BYTES, 'the table: its words');
    assert.ok(TABLE_BYTES < 32 << 10, `${TABLE_BYTES} bytes, whatever plays`);
    assert.ok(liesIn(table, run.memory), 'in the run\'s memory');
    assert.equal(placed(run), 2, 'a step of each arena, the table among the run\'s small places');
    const { arenaAt, ringsAt } = tableViews(table);
    assert.deepEqual([arenaAt, ringsAt].map(at=>run.spansAt(at).figures().bytes),
        [ARENA_STEP, RINGS_STEP], 'as far as used');
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.api.pump();
    assert.deepEqual(playingVoices(f), [BUFFER_BYTES], 'a voice in it, read where it lies');
    output.release();
    assert.equal(placed(run), 0, 'and given back once released');
});

/**
 * The module over a fixture, as `playing` makes it, with no sound device opened yet.
 *
 * @param {any} run  the run's memory @param {Record<string, any>} [more]  the module's other
 *     configuration
 */
async function bare(run, more = {}){
    const f = fixture();
    const api = await audioModule.create({ ...f.config, run, ...more }, {
        requireApi: (/** @type {string} */ name)=>/** @type {any} */ ({
            bridge: { callGuest: async()=>0 }, win32: testWin32(), memory: f.memory,
        })[name],
        provide: ()=>{},
    });
    return { ...f, api };
}

test('the sound output is made at the program\'s first sound device, not with the machine,'
    + ' and told to the run', async()=>{
    const run = await oneOutputRun();
    /** @type {any[]} */
    const opened = [];
    const f = await bare(run, { opened: (/** @type {any} */ memory)=>opened.push(memory) });
    assert.equal(f.api.output(), null);
    assert.equal(placed(run), 0, 'a program that plays nothing holds none');
    const dsound = f.api.libraries()['DSOUND.dll'];
    assert.equal(dsound.DirectSoundCreate.handler([0, OUT_AT, 0]), DS_OK);
    assert.ok(f.view.getUint32(OUT_AT, true) !== 0);
    assert.equal(placed(run), 2);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].table, f.api.output().table, 'the run told of the table it reads');
    assert.equal(dsound.DirectSoundCreate8.handler([0, OUT_AT, 0]), DS_OK);
    assert.equal(placed(run), 2, 'made once');
    assert.equal(opened.length, 1);
    f.api.output().release();
});

test('with no room for the sound output in the run\'s memory the machine starts, and its sound'
    + ' devices answer that there is none, as Windows does without one', async()=>{
    /** @type {string[]} */
    const said = [];
    const f = await bare(await createMemory({ memory: { hot: 2 << 20 }, threads: 4 }),
        { divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            said.push(`${api}: ${detail}`) });
    const DSERR_NODRIVER = 0x88780078 | 0;
    const dsound = f.api.libraries()['DSOUND.dll'];
    f.view.setUint32(OUT_AT, 0xdeadbeef, true);
    assert.equal(dsound.DirectSoundCreate.handler([0, OUT_AT, 0]), DSERR_NODRIVER);
    assert.equal(f.view.getUint32(OUT_AT, true), 0, 'no object handed out');
    assert.equal(dsound.DirectSoundCreate8.handler([0, OUT_AT, 0]), DSERR_NODRIVER);
    assert.equal(f.api.output(), null);
    assert.equal(f.api.openOutput(), null);
    assert.equal(said.filter(line=>line.includes('no room')).length, 1, 'said once');
});

test('a process that replaces another mixes into the same sound output', async()=>{
    // The table is the machine's, not the program's: the page was handed it
    // before the program changed and its worklet holds it across the change.
    // A child that made its own left that reader on a dead buffer -- audible
    // as a menu with no sound at all.
    const first = await playing();
    const inherited = { table: first.api.output().table };
    const f = await playing({ memory: inherited, run: first.run });
    assert.equal(f.api.output().table, inherited.table, 'the output the reader already holds');

    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.api.pump();
    assert.deepEqual(playingVoices(f), [BUFFER_BYTES],
        'and the child\'s buffer is a voice in it, which the reader that held it hears');
});
test('a build with nothing draining the ring does not read a buffer out', async()=>{
    // Every sample read out here would be mixed and then thrown away, and this
    // runs on every mix of every turn. The cursors still move -- that is
    // DirectSound's own business and the program watches them -- but there is
    // nothing on the other end for the sound to reach.
    const f = await playing({ drained: false });
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.advance(50);
    f.api.pump();

    assert.equal(f.api.output().diagnostics().tracks, 0, 'no track was opened');
    assert.equal(f.api.output().diagnostics().produced, 0, 'and nothing was mixed');
});

test('a buffer nobody played contributes nothing', async()=>{
    const f = await playing();
    f.advance(50);
    assert.equal(f.api.pump(), 0);
    assert.equal(f.api.output().diagnostics().tracks, 0, 'and opens no track');
});

test('with shared memory, a playing buffer is a sound card\'s voice over the buffer\'s own bytes',
    async()=>{
        // Not converted, not silence, not pushed a turn at a time: the whole
        // buffer mirrored for the device to read on its own clock.
        const loud = await playing();
        loud.call(loud.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
        loud.api.pump();

        const table = loud.api.output().table;
        const words = slotWords(table, 0);
        assert.equal(words.engine[KIND], KIND_DMA, 'a voice, not a queue');
        assert.equal(words.engine[LENGTH], BUFFER_BYTES, 'the whole buffer');
        assert.equal(isPlaying(words), true);
        assert.equal(words.engine[LOOPING], 1);
        const base = words.engine[BASE] * ARENA_UNIT;
        const mirror = new Uint8Array(loud.run.memory.buffer, base, BUFFER_BYTES);
        assert.ok(mirror.every(byte=>byte === 0x40),
            'byte-equal to what the guest wrote');
    });

test('with shared memory, a buffer\'s voice plays from where Play found the cursor, not from where'
    + ' it stood at the next pump', async()=>{
    // The voice was opened at the next pump while the cursor ran on by the
    // clock from Play, and was put where it had got to: the first few
    // milliseconds of every sound were never heard (a streamed tone came out
    // 4-6 ms short).
    const loud = await playing();
    loud.call(loud.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    const words = ()=>slotWords(loud.api.output().table, 0);
    assert.equal(words().engine[KIND], KIND_DMA, 'the voice is there at Play');
    assert.equal(isPlaying(words()), true);
    loud.advance(5);
    loud.api.pump();
    assert.equal(cursorOf(words()), 0, 'from the start of the buffer');
});

test('with shared memory, a buffer\'s pan reaches its voice', async()=>{
    const f = await playing();
    f.call(f.buffer, 'SetPan', [10000]);
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.api.pump();

    const table = f.api.output().table;
    const block = new Float32Array(2 * 2);
    playSlot(f.run, table, block, 2);
    assert.equal(block[0], 0, 'DSBPAN_RIGHT leaves the left silent');
    assert.ok(block[1] > 0);
});

test('with shared memory, a volume or a pan changed while the buffer plays reaches its voice at'
    + ' the next turn, and only what changed is given again', async()=>{
    const f = await playing();
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.api.pump();
    const table = f.api.output().table;
    const heard = ()=>{
        const block = new Float32Array(2 * 2);
        playSlot(f.run, table, block, 2);
        return [...block.subarray(0, 2)];
    };
    const [left, right] = heard();
    assert.ok(left > 0 && right > 0);
    f.api.pump();
    assert.deepEqual(heard(), [left, right], 'a turn with nothing changed changes nothing');
    f.call(f.buffer, 'SetVolume', [-10000]);
    f.api.pump();
    assert.deepEqual(heard(), [0, 0], 'DSBVOLUME_MIN silences it');
    f.call(f.buffer, 'SetVolume', [0]);
    f.call(f.buffer, 'SetPan', [-10000]);
    f.api.pump();
    const [panned, silent] = heard();
    assert.ok(panned > 0, 'its volume back');
    assert.equal(silent, 0, 'DSBPAN_LEFT leaves the right silent');
});

test('with shared memory, a retuned buffer\'s slot reads at its new rate', async()=>{
    const f = await playing();
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.advance(50);
    f.api.pump();
    f.call(f.buffer, 'SetFrequency', [44100]);
    f.advance(20);
    f.api.pump();

    assert.equal(slotWords(f.api.output().table, 0).engine[SLOT_RATE], 44100);
});

test('with shared memory, a stalled engine thread is not heard: the device plays on', async()=>{
    // The crackle a busy engine made: the bytes left for the audio thread only
    // when the engine ran, so a load or a translation that held it for a few
    // tens of milliseconds emptied the device while the program's own buffer
    // held most of a second. Now the device reads the buffer itself, the way
    // a sound card's DMA does, and the program's cursor is where it reads.
    const f = await playing();
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.api.pump();

    const table = f.api.output().table;
    const outputRate = f.api.output().sampleRate;
    const played = playedIn(table, f.run);
    const block = new Float32Array(128 * 2);
    // Three hundred milliseconds of device blocks, and not one pump.
    const blocks = Math.ceil(outputRate * 0.3 / 128);
    const counted = copyOf(tableViews(table).counts);
    const counts = ()=>counted.look();
    const starvedBefore = counts()[STARVED_BLOCKS];
    for (let at = 0; at < blocks; at++)
    {
        mixBlock(played, block, 128);
    }
    assert.equal(counts()[STARVED_BLOCKS] - starvedBefore, 0,
        'every block had the program\'s sound in it');
    assert.equal(counts()[BLOCKS] >= blocks, true);

    const position = played.words(0)[POSITION];
    const expected = Math.floor(blocks * 128 * RATE / outputRate) * CHANNELS * (BITS / 8);
    assert.ok(Math.abs(position - expected) <= CHANNELS * (BITS / 8) * 2,
        `the device moved the cursor (${position} against ${expected})`);
    f.view.setUint32(OUT_AT, 0xffffffff, true);
    assert.equal(f.call(f.buffer, 'GetCurrentPosition', [OUT_AT, 0]), DS_OK);
    assert.equal(f.view.getUint32(OUT_AT, true), position,
        'and it is the cursor the program reads');
});

test('with shared memory, what the device plays and nobody wrote is counted stale', async()=>{
    // The device reads the buffer on its own clock, so a refill that comes
    // late is heard as the last lap again -- and counted, on this path too.
    const f = await playing();
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.api.pump();
    const table = f.api.output().table;
    const outputRate = f.api.output().sampleRate;
    const played = playedIn(table, f.run);
    const block = new Float32Array(128 * 2);
    for (let at = 0; at < Math.ceil(outputRate * 0.6 / 128); at++)
    {
        mixBlock(played, block, 128);
    }
    f.advance(600);
    f.api.pump();
    // The fixture filled the buffer behind the program's back: nothing of it
    // was ever unlocked, so all the device played is stale.
    assert.ok(f.held.stale.bytes > 0, `stale ${f.held.stale.bytes}`);
});

test('with shared memory, a released DirectSound buffer frees its slot: 40 over a session '
    + 'never fall back', async()=>{
    // The seam never called track.close() when a buffer's references reached
    // zero, and neither the device nor anything else ever freed a slot on
    // its own -- so the ceiling was not "32 buffers open at once" but "32
    // buffers played, ever, in the session": the ordinary DirectSound idiom of
    // creating and releasing a buffer per sound effect exhausted every slot
    // permanently the first time 32 had ever been played.
    const f = await playing();
    for (let i = 0; i < 40; i++)
    {
        assert.equal(f.call(f.root, 'CreateSoundBuffer', [DESC_AT, OUT_AT + 4, 0]), DS_OK);
        const pointer = f.view.getUint32(OUT_AT + 4, true);
        // f.objectAt() answers the publisher's adapter, not the raw buffer;
        // the raw buffer -- with `.address` and a plain, non-COM `.release()`
        // a test can call directly -- is the adapter's own `.api`.
        const raw = f.objectAt(pointer).api;
        f.bytes.fill(0x40, raw.address, raw.address + BUFFER_BYTES);

        f.call(pointer, 'Play', [0, 0, DSBPLAY_LOOPING]);
        f.advance(50);
        f.api.pump(); // opens the track and feeds it

        raw.release(); // the program is done with it
        f.api.pump(); // feedBuffers notices the release and closes the track

        // Only the reader (a device block, standing in for the worklet) frees
        // the slot.
        const table = f.api.output().table;
        mixBlock(playedIn(table, f.run), new Float32Array(2), 1);
    }
    assert.equal(f.api.output().diagnostics().fallbackTracks, 0,
        'no fallback after releasing every buffer before the next one opened');
});

test('buffers kept loaded and stopped leave the walk; the one played stays', async()=>{
    // A program that loads every sound it has once and plays a few at a time
    // was walked a thousand buffers, twice, on every turn.
    const f = await playing();
    /** @type {number[]} */
    const made = [];
    for (let i = 0; i < 40; i++)
    {
        assert.equal(f.call(f.root, 'CreateSoundBuffer', [DESC_AT, OUT_AT + 4, 0]), DS_OK);
        made.push(f.view.getUint32(OUT_AT + 4, true));
    }
    f.api.pump();
    f.api.pump();
    assert.ok(f.api.feeding().awake <= 1, `${f.api.feeding().awake} still walked`);
    f.call(made[20], 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.advance(50);
    f.api.pump();
    f.api.pump();
    const { awake, watched } = f.api.feeding();
    assert.deepEqual([awake, watched], [0, 1], 'the one playing, which its voice is watched of');
    assert.equal(f.api.buffers().length, 41, 'and every one is still there to be played');
});

test('with nothing listening, a released buffer still leaves the walk', async()=>{
    // A build with no sound device reads nothing out, but it still walks every
    // buffer before each mix for its notifications; one that never let go of a
    // released buffer walked everything the program had ever made.
    const f = await playing({ drained: false });
    for (let i = 0; i < 40; i++)
    {
        assert.equal(f.call(f.root, 'CreateSoundBuffer', [DESC_AT, OUT_AT + 4, 0]), DS_OK);
        const pointer = f.view.getUint32(OUT_AT + 4, true);
        f.call(pointer, 'Play', [0, 0, DSBPLAY_LOOPING]);
        f.objectAt(pointer).api.release();
        f.api.pump();
    }
    assert.equal(f.api.buffers().length, 1, 'only the buffer the program still holds');
    assert.equal(f.api.feeding().refusedFills, 40, 'and still nothing was read out');
});

/** Somewhere to put a DSBPOSITIONNOTIFY the guest would have filled in. */
const NOTIFY_AT = 0x400;

/** @param {any} f @param {number} event */
function askToBeWokenHalfWay(f, event){
    f.view.setUint32(NOTIFY_AT, BUFFER_BYTES / 2, true);
    f.view.setUint32(NOTIFY_AT + 4, event, true);
    const notify = f.config.publishInterface(f.objectAt(f.buffer), IID_IDirectSoundNotify);
    assert.ok(notify !== 0, 'the buffer offers the notify interface');
    assert.equal(f.call(notify, 'SetNotificationPositions', [1, NOTIFY_AT]), DS_OK);
}

test('a position a program asked to be woken at wakes it', async()=>{
    // A program that streams into a sound buffer does not poll it: it asks to be
    // told when playback reaches a position and waits on an event, and the
    // thread that refills the buffer is that wait. Nothing ever tested those
    // positions, so the wake never came, the refill never happened, and a title
    // that had set its sound up correctly sat in silence with several threads
    // blocked for ever.
    const f = await playing();
    const EVENT = 0x4058;
    askToBeWokenHalfWay(f, EVENT);
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);

    f.advance(1);
    deviceReads(f, 1);
    f.api.pump();
    assert.deepEqual(f.signalled, [], 'not before playback reaches it');

    // Past the half-second mark the position sits at, as far as the device read.
    f.advance(600);
    deviceReads(f, 600);
    f.api.pump();
    assert.deepEqual(f.signalled, [EVENT], 'and exactly once when it does');
});
test('a program is woken even when nothing is listening to the sound', async()=>{
    // The wake is owed whether or not anything drains the ring. A build with no
    // sound device must not hang the program that asked for one.
    const f = await playing({ drained: false });
    const EVENT = 0x4060;
    askToBeWokenHalfWay(f, EVENT);
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.advance(600);
    f.api.pump();

    assert.deepEqual(f.signalled, [EVENT]);
});

test('the MPEG provider is a library beside DirectSound, with an entry point', async()=>{
    // A sound library of this era loads the provider itself and expects its
    // DllMain to register with it; a table without one would load and stay
    // silent, which the program reads as "no decoder for this file".
    const f = await playing();
    const provider = f.api.libraries()['Mp3dec.asi'];
    assert.ok(provider, 'listed with the rest');
    assert.deepEqual(f.api.runtimes(), ['Mp3dec.asi'],
        'and a runtime the engine answers for, whoever brought a copy');
    assert.equal(argBytesOf(provider?.DllMain), 12);
    assert.ok(provider?.ASI_stream_open && provider?.ASI_stream_process);
    assert.deepEqual(audioModule.diagnostics().metrics?.mp3, {
        registered: false, provider: 0, opens: 0, failedOpens: 0, open: 0, samplesOut: 0,
        lastError: '', recent: [], streams: [],
    });
});

test('DirectSound\'s ordinals are offered beside its table', async()=>{
    // The assembling caller synthesises every library with the numbers its
    // layer declares, and a program that imports by number needs Windows'.
    const f = await playing();
    const ordinals = f.api.ordinals()['DSOUND.dll'];
    assert.equal(ordinals[1], 'DirectSoundCreate');
    assert.equal(ordinals[2], 'DirectSoundEnumerateA');
    assert.equal(ordinals[11], 'DirectSoundCreate8');
});

test('the MPEG provider can be left out, for a run to compare against', async()=>{
    const f = fixture();
    const api = await audioModule.create({ ...f.config, mp3: false }, {
        requireApi: (/** @type {string} */ name)=>
            name === 'bridge' ? { callGuest: async()=>0 }
                : name === 'win32' ? testWin32() : f.memory,
        provide: ()=>{},
    });
    assert.deepEqual(Object.keys(api.libraries()), ['DSOUND.dll']);
    assert.deepEqual(api.runtimes(), [], 'and then the copy the program brought is what loads');
});

/**
 * A mixer fed as a guest mixing thread feeds one: every 5 ms it writes, 1424
 * bytes at a time, up to 65 ms past the play cursor it reads -- until the
 * machine running it stalls for `stallMs` in its second lap, when it writes
 * nothing and the device plays on. Answers what the device played that
 * nobody had written since the lap before, and how far the cursor moved over
 * the stall.
 *
 * @param {number} stallMs
 */
async function refillAcrossAStall(stallMs){
    const f = await playing();
    const [held] = f.api.buffers();
    const table = f.api.output().table;
    const outputRate = f.api.output().sampleRate;
    const device = playedIn(table, f.run);
    const block = new Float32Array(128 * 2);
    const bytesPerMs = RATE * CHANNELS * (BITS / 8) / 1000;
    const LOCK_AT = 0x380;
    /** @param {number} from @param {number} length */
    const write = (from, length)=>{
        assert.equal(f.call(f.buffer, 'Lock',
            [from, length, LOCK_AT, LOCK_AT + 4, LOCK_AT + 8, LOCK_AT + 12, 0]), DS_OK);
        const [a, al, b, bl] = [0, 4, 8, 12].map(at=>f.view.getUint32(LOCK_AT + at, true));
        assert.equal(f.call(f.buffer, 'Unlock', [a, al, b, bl]), DS_OK);
    };
    const cursor = ()=>{
        assert.equal(f.call(f.buffer, 'GetCurrentPosition', [OUT_AT, OUT_AT + 4]), DS_OK);
        return f.view.getUint32(OUT_AT, true);
    };
    // Primed whole before it plays, as a program primes a streaming buffer.
    write(0, BUFFER_BYTES);
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.api.pump();
    const staleBefore = held.stale.bytes;
    let written = BUFFER_BYTES;
    let played = 0;
    let last = 0;
    let movedInStall = 0;
    for (let ms = 0; ms < 1700; ms += 5)
    {
        for (let frames = 0; frames < outputRate * 0.005; frames += 128)
        {
            mixBlock(device, block, 128);
        }
        f.advance(5);
        if (ms >= 1200 && ms < 1200 + stallMs)
        {
            continue;
        }
        f.api.pump();
        const play = cursor();
        const moved = (play - last + BUFFER_BYTES) % BUFFER_BYTES;
        if (ms === 1200 + stallMs)
        {
            movedInStall = moved;
        }
        played += moved;
        last = play;
        while (written < played + 65 * bytesPerMs)
        {
            const at = written % BUFFER_BYTES;
            const length = Math.min(1424, BUFFER_BYTES - at);
            write(at, length);
            written += length;
        }
    }
    return { stale: held.stale.bytes - staleBefore, movedInStallMs: movedInStall / bytesPerMs };
}

test('a streaming buffer whose writer stalls is held where it was written, not replayed', async()=>{
    // A guest thread mixes into a looping buffer a few tens of milliseconds
    // past the play cursor, and the machine that runs it can stall for longer
    // than that -- a load, a translation. Played on round the circle, the
    // device replays the lap before: the crackle. A buffer the program writes
    // into while it plays is a stream, and the device waits at the end of
    // what was written, as a stream waits for its data, silent meanwhile.
    const steady = await refillAcrossAStall(0);
    assert.equal(steady.stale, 0, 'a writer that keeps up is never waited for');
    const stalled = await refillAcrossAStall(120);
    assert.equal(stalled.stale, 0, 'nothing the program had not written is played');
    assert.ok(stalled.movedInStallMs < 80,
        `the cursor stops where the writing did (${stalled.movedInStallMs.toFixed(0)} ms on)`);
});

test('a stream whose writer stalls for longer than a quarter second is still not replayed',
    async()=>{
        // Given up on after 250 ms, the device played on round the circle --
        // the lap before, a passage heard twice -- while the writer was only
        // late: until it has been gone a whole lap, what lies ahead is stale.
        const stalled = await refillAcrossAStall(600);
        assert.equal(stalled.stale, 0, 'nothing the program had not written is played');
    });

test('a sound device made again after the last one was let go of is heard', async()=>{
    // TRON 2.0 makes its device again for each level: the stream buffer and
    // the device are released, the primary buffer it played is not, and a new
    // device's primary and stream buffer are made and played. The new stream
    // has to be a voice the device plays, as the first was.
    const f = await playing();
    const PRIMARY_DESC = 0x500;
    f.view.setUint32(PRIMARY_DESC + DSBUFFERDESC.dwSize, DSBUFFERDESC.SIZE, true);
    f.view.setUint32(PRIMARY_DESC + DSBUFFERDESC.dwFlags, 1, true);
    assert.equal(f.call(f.root, 'SetCooperativeLevel', [0x1c, 2]), DS_OK);
    assert.equal(f.call(f.root, 'CreateSoundBuffer', [PRIMARY_DESC, OUT_AT + 8, 0]), DS_OK);
    const primary = f.view.getUint32(OUT_AT + 8, true);
    assert.equal(f.call(primary, 'Play', [0, 0, DSBPLAY_LOOPING]), DS_OK);
    f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
    f.advance(50);
    f.api.pump();
    assert.ok(playingVoices(f).includes(BUFFER_BYTES), 'the first device is heard');

    f.call(f.buffer, 'Stop', []);
    // The bridge's IUnknown, which this fixture does not have: the objects'
    // own counts, as a release through it reaches them.
    assert.equal(f.objectAt(f.buffer).release(), 0);
    assert.equal(f.objectAt(f.root).release(), 0);

    const dsound = f.api.libraries()['DSOUND.dll'];
    assert.equal(dsound.DirectSoundCreate.handler([0, OUT_AT, 0]), DS_OK);
    const root = f.view.getUint32(OUT_AT, true);
    assert.equal(f.call(root, 'SetCooperativeLevel', [0x1c, 2]), DS_OK);
    assert.equal(f.call(root, 'CreateSoundBuffer', [PRIMARY_DESC, OUT_AT + 8, 0]), DS_OK);
    assert.equal(f.call(f.view.getUint32(OUT_AT + 8, true), 'Play', [0, 0, DSBPLAY_LOOPING]),
        DS_OK);
    assert.equal(f.call(root, 'CreateSoundBuffer', [DESC_AT, OUT_AT + 4, 0]), DS_OK);
    const stream = f.view.getUint32(OUT_AT + 4, true);
    const held = f.api.buffers().at(-1);
    f.bytes.fill(0x40, held.address, held.address + BUFFER_BYTES);
    assert.equal(f.call(stream, 'Play', [0, 0, DSBPLAY_LOOPING]), DS_OK);
    f.advance(50);
    f.api.pump();
    assert.ok(playingVoices(f).includes(BUFFER_BYTES), 'the second device is heard too');
});

test('a program that writes the primary buffer itself is heard from it', async()=>{
    // At DSSCL_WRITEPRIMARY there is no secondary buffer: the program mixes
    // into the primary one and plays it. Passed over as the mix target, the
    // device was given nothing.
    const f = await playing();
    const PRIMARY_DESC = 0x500;
    f.view.setUint32(PRIMARY_DESC + DSBUFFERDESC.dwSize, DSBUFFERDESC.SIZE, true);
    f.view.setUint32(PRIMARY_DESC + DSBUFFERDESC.dwFlags, 1, true);
    for (const [level, heard] of /** @type {[number, boolean][]} */ ([[2, false], [4, true]]))
    {
        assert.equal(f.call(f.root, 'SetCooperativeLevel', [0x1c, level]), DS_OK);
        assert.equal(f.call(f.root, 'CreateSoundBuffer', [PRIMARY_DESC, OUT_AT + 8, 0]), DS_OK);
        const primary = f.view.getUint32(OUT_AT + 8, true);
        const held = f.api.buffers().find((/** @type {any} */ b)=>b.primary);
        f.bytes.fill(0x40, held.address, held.address + held.bytes);
        assert.equal(f.call(primary, 'Play', [0, 0, DSBPLAY_LOOPING]), DS_OK);
        f.advance(50);
        f.api.pump();
        assert.equal(playingVoices(f).includes(held.bytes), heard, `level ${level}`);
    }
});

test('the MP3 codec\'s region lies whole in one frame of the program\'s heap, so what it decodes'
    + ' into the window of it is there after', async()=>{
    /** @type {any} */
    const win32 = testWin32();
    const heap = win32.heap();
    // The next block free would lie over a frame's edge.
    let next = 0x4c000;
    /** @type {number[]} */
    const given = [];
    heap.allocate = (/** @type {number} */ bytes, { alignment = 16 } = {})=>{
        const at = Math.ceil(next / alignment) * alignment;
        next = at + bytes;
        given.push(at);
        return at;
    };
    /** @type {any} */
    let codec = null;
    win32.installAcmCodec = (/** @type {any} */ made)=>{
        codec = made;
    };
    const f = fixture();
    // The decoder works in the run's memory, where a program's is.
    const bytes = roomIn(0x100000);
    const frameOf = (/** @type {number} */ at)=>Math.floor(at / 0x10000);
    const memory = { ...f.memory,
        // As a space's: frames apart are answered with a copy of them joined.
        window: (/** @type {number} */ at, /** @type {number} */ length)=>
            (length > 0 && frameOf(at) !== frameOf(at + length - 1) ? bytes.slice(at, at + length)
                : bytes.subarray(at, at + length)),
        writeBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ data)=>
            bytes.set(data, at) };
    await audioModule.create({ ...f.config, run: soundRun }, {
        requireApi: (/** @type {string} */ name)=>({
            bridge: { callGuest: async()=>0 }, win32, memory,
        })[name],
        provide: ()=>{},
    });
    const stream = codec.open({ tag: 0x55, rate: 22050, channels: 2, bits: 0,
        averageBytes: 16000 });
    assert.equal(given.length, 1, 'its state in the program\'s heap');
    const frames = makeStream({ version: 2, rate: 0, mode: 0, extension: 0, kind: 'long' }, 7, 3);
    const state = new Uint8Array(LAYER3_STATE_BYTES + 8);
    const pcm = new Int16Array(1152 * 2);
    let source = 0x80000;
    for (const { frame } of frames)
    {
        bytes.set(frame, source);
        source += frame.length;
    }
    const { produced } = stream.convert(0x80000, source - 0x80000, 0xa0000, 0x10000);
    const samples = 576 * 2 * 2;
    assert.equal(produced, frames.length * samples);
    frames.forEach(({ frame }, k)=>{
        assert.ok(decodeLayer3Frame(state.subarray(0, LAYER3_STATE_BYTES), frame, pcm));
        assert.deepEqual(bytes.slice(0xa0000 + k * samples, 0xa0000 + (k + 1) * samples),
            new Uint8Array(pcm.buffer).slice(0, samples), `frame ${k}`);
    });
});

test('a win32 refusing its class registry or the MP3 codec is a failure', async()=>{
    /** @param {any} win32 */
    const create = win32=>{
        const f = fixture();
        return audioModule.create({ ...f.config, drained: true }, {
            requireApi: (/** @type {string} */ name)=>({
                bridge: { callGuest: async()=>0 }, win32, memory: f.memory,
            })[name],
            provide: ()=>{},
        });
    };
    const api = await create(testWin32());
    assert.ok(api.libraries()['DSOUND.dll']);
    assert.ok(api.dmusic(), 'the classes of DirectMusic are registered');
    assert.equal(api.output(), null, 'no output held before a sound device is opened');
    await assert.rejects(create(testWin32({ com: ()=>{
        throw new Error('the class registry is not made yet');
    } })), /the class registry is not made yet/);
    await assert.rejects(create(testWin32({ installAcmCodec: ()=>{
        throw new Error('the codec manager refused it');
    } })), /the codec manager refused it/);
});

for (const [why, held] of /** @type {const} */ ([['every slot of the output held', true],
    ['the sound device standing', false]]))
{
    test(`a DirectSound buffer plays a second of sound in a second, ${why}, says it is not heard,`
        + ' and is heard once it can be', async()=>{
        /** @type {string[]} */
        const said = [];
        const f = await playing({ divergence: (/** @type {any[]} */ ...one)=>
            said.push(one.join(' ')) });
        const others = Array.from({ length: held ? SLOTS : 0 }, ()=>f.api.output().open({
            sampleRate: 48000, channels: 2, bitsPerSample: 16 }));
        f.call(f.buffer, 'Play', [0, 0, DSBPLAY_LOOPING]);
        const BYTES_A_MS = BUFFER_BYTES / 1000;
        let last = 0;
        /** What the play cursor goes in `ms`, the device running or not. */
        const goes = (/** @type {number} */ ms, /** @type {boolean} */ runs)=>{
            let went = 0;
            for (let at = 0; at < ms; at += 8)
            {
                f.advance(8);
                runs && deviceReads(f, 8);
                f.api.pump();
                assert.equal(f.call(f.buffer, 'GetCurrentPosition', [OUT_AT + 8, 0]), DS_OK);
                const play = f.view.getUint32(OUT_AT + 8, true);
                const by = (play - last + BUFFER_BYTES) % BUFFER_BYTES;
                assert.ok(by < BUFFER_BYTES / 2, `from ${last} to ${play}`);
                went += by;
                last = play;
            }
            return went / BYTES_A_MS;
        };
        goes(800, held);
        const went = goes(2000, held);
        assert.ok(went > 1960 && went < 2040, `${went} ms in 2000`);
        assert.equal(said.filter(one=>/not heard.* loss$/.test(one)).length, 1, said.join('; '));
        assert.deepEqual(playingVoices(f), []);
        others.forEach(track=>track.close());
        const after = goes(1000, true);
        assert.ok(after > 900 && after < 1100, `${after} ms in 1000 as it comes back`);
        assert.deepEqual(playingVoices(f), [BUFFER_BYTES], 'a voice of the device\'s');
    });
}
