/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { soundMemory, soundRun } from './sound.fixture.js';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';

import { createMixer } from './mixer.js';
import {
    DROP_TO, STATE, GENERATION, SLOTS, MIXED_FRAMES, SLOT_BYTES, RATE, resampleInto, FRESH,
    mixBlock, STREAM, BASE,
    STATE_OPEN, STATE_CLOSED, DEVICE_LEAD_MS, tableViews, playedTable, writerOf,
} from './mix.js';
import { copyOf } from '../../../system/seqlock-copy.js';

/** Sixteen-bit stereo at the output's own rate: no conversion in the way. */
const DIRECT = { sampleRate: 48000, channels: 2, bitsPerSample: 16 };

/** @param {number[]} samples signed 16-bit, interleaved */
const pcm16 = samples=>{
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    samples.forEach((value, at)=>view.setInt16(at * 2, value, true));
    return bytes;
};

/**
 * A mixer whose device has begun: from then on a closed slot is the device's to free.
 *
 * @template T @param {T} mixer @returns {T}
 */
const begun = mixer=>{
    mixBlock(playedTable(/** @type {any} */ (mixer).table), new Float32Array(2), 1);
    return mixer;
};

/**
 * A slot of a mixer's table as a test looks at it: the engine's words as they
 * stand, its ring, the device's words to write as the audio thread would, and
 * one block of the device's (`play`).
 */
const slotView = (/** @type {any} */ mixer, /** @type {number} */ slot)=>{
    const parts = tableViews(mixer.table).slots[slot];
    const device = playedTable(mixer.table);
    return {
        engine: copyOf(parts.engine),
        ring: parts.ring,
        pcm: parts.pcm,
        device: writerOf(parts.device),
        play: ()=>resampleInto(device.slots[slot], device.claims, new Float32Array(2), 1,
            device.arena, mixer.sampleRate),
    };
};

/** What makes a voice's bytes, all `value`. @param {number} value */
const filled = value=>(/** @type {number} */ _from, /** @type {number} */ bytes,
    /** @type {Uint8Array} */ into, /** @type {number} */ at)=>into.fill(value, at, at + bytes);

test('with a shared table, write puts the guest\'s own bytes into the slot', ()=>{
    // There is no `convert` in this backend's own module for a spy to catch --
    // its absence is the point -- so the assertion is on the observable
    // instead: the bytes that land in the slot are the bytes that went in,
    // unrounded, and `WRITTEN` moved by exactly that many.
    const mixer = createMixer({ made: soundMemory() });
    const track = mixer.open(DIRECT);
    const written = pcm16([1234, -1234, 5678, -5678]);

    // The return value is output frames, not bytes taken -- `DIRECT` is the
    // output's own rate, so two stereo input frames are two output frames.
    const taken = track.write(written);
    assert.equal(taken, 2, 'the whole buffer fit, as output frames');

    const { ring, pcm } = slotView(mixer, track.slot);
    assert.equal(ring.written(), written.length,
        'the ring\'s written count moved by the guest\'s own bytes, unrounded');
    assert.deepEqual([...pcm.subarray(0, written.length)], [...written],
        'byte-equal: nothing converted it');
});

test('with a shared table, a retuned track tells the reader its new rate', ()=>{
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const track = mixer.open({ sampleRate: 22050, channels: 2, bitsPerSample: 16 });
    track.retune(44100);
    const { engine } = slotView(mixer, track.slot);
    assert.equal(engine.look()[RATE], 44100, 'the audio thread resamples from it');
    assert.equal(track.format.sampleRate, 44100);
    assert.equal(track.capacityFrames, 44100 / 5, 'two hundred milliseconds at the new rate');
    assert.equal(track.write(pcm16(new Array(882).fill(0))), 480,
        'what a write became is counted at the new rate too');
});

test('with a shared table, pump() allocates no Float32Array', ()=>{
    const seen = { count: 0 };
    class CountingFloat32Array extends Float32Array {
        /** @param {ConstructorParameters<typeof Float32Array>} args */
        constructor(...args){
            super(...args);
            seen.count++;
        }
    }
    const realFloat32Array = globalThis.Float32Array;
    globalThis.Float32Array = /** @type {any} */ (CountingFloat32Array);
    try
    {
        const mixer = createMixer({ made: soundMemory() });
        const track = mixer.open(DIRECT);
        track.write(pcm16([1000, 1000]));
        seen.count = 0;
        mixer.pump();
        assert.equal(seen.count, 0, 'no Float32Array was allocated by pump()');
    }
    finally
    {
        globalThis.Float32Array = realFloat32Array;
    }
});

test('with a shared table, playedBytes() credits a one-frame probe whole: held, once the '
    + 'reader consumed it; playing, at once, within the adapter\'s lead', ()=>{
    const mixer = createMixer({ made: soundMemory() });
    const track = mixer.open(DIRECT); // the output's own rate: no resampling in the way
    const probe = pcm16([1000, -1000]);
    track.paused = true;
    track.write(probe);
    assert.equal(track.playedBytes(), 0, 'not played until the reader has looked at it');

    // Stand in for the audio thread: consume the way resampleInto does.
    const { ring } = slotView(mixer, track.slot);
    ring.consume(probe.length);

    assert.equal(track.playedBytes(), probe.length, 'credited whole once consumed');

    const playing = mixer.open(DIRECT);
    playing.write(probe);
    assert.equal(playing.playedBytes(), probe.length, 'playing: taken whole at once');
});

test('the audio adapter: a track tells what it took DEVICE_LEAD_MS ahead of the audio thread,'
    + ' never past what was written, never back, and not while it is held', ()=>{
    const lead = 48000 * DEVICE_LEAD_MS / 1000 * 4;
    const shared = createMixer({ made: soundMemory() });
    const table = shared.open(DIRECT);
    const { ring } = slotView(shared, table.slot);
    table.paused = true;
    table.write(new Uint8Array(lead * 2));
    assert.equal(table.playedBytes(), 0, 'held, as a stream before its Start: not taken');
    table.paused = false;
    assert.equal(table.playedBytes(), lead, 'let go: the lead taken at once');
    ring.consume(1000);
    assert.equal(table.playedBytes(), 1000 + lead, 'the lead ahead of what the reader read');
    ring.consume(lead * 2 - 4 - 1000);
    assert.equal(table.playedBytes(), lead * 2, 'never past what was written');
    table.paused = true;
    assert.equal(table.playedBytes(), lead * 2, 'never back');
    table.reset();
    assert.equal(table.playedBytes(), 0, 'from zero after a reset');
});

test('with a shared table, a backlog past the depth sets DROP_TO', ()=>{
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const track = mixer.open(DIRECT);
    // 12,000 frames (48,000 samples, stereo) -- past capacityFrames (9,600, 200
    // ms at 48 kHz) and still under one slot's 65,536-byte ring.
    track.write(pcm16(new Array(24000).fill(1000)));

    assert.ok(track.pending() > track.capacityFrames, 'the assumption under this test');
    track.reset();

    const { engine, ring } = slotView(mixer, track.slot);
    assert.equal(engine.look()[DROP_TO], ring.written(), 'DROP_TO caught up to what was written');
    assert.equal(track.pending(), 0, 'and the track\'s own view agrees');
});

test('with a shared table, a closed slot is freed by the reader and reused', ()=>{
    // SLOTS slots (mix.js): fill them all, close one, and the next
    // open() must reuse it -- otherwise a game that opens and closes many
    // short-lived buffers over a session exhausts every slot and falls back
    // permanently.
    const mixer = begun(createMixer({ made: soundMemory() }));
    const tracks = [];
    for (let i = 0; i < SLOTS; i++)
    {
        tracks.push(mixer.open(DIRECT));
    }
    assert.equal(mixer.open(DIRECT).slot, -1, 'one track past them falls back: no free slot');

    const closing = tracks[5];
    const closedSlot = closing.slot;
    closing.close();

    // Only the reader (resampleInto, here standing in for the worklet) may
    // free the slot -- closing it alone must not make it reusable yet.
    assert.equal(mixer.open(DIRECT).slot, -1, 'still no free slot before the reader has run');

    slotView(mixer, closedSlot).play();

    const reused = mixer.open(DIRECT);
    assert.equal(reused.slot, closedSlot, 'the next open() reuses the freed slot');
});

test('with a shared table, write() returns output frames, not bytes', ()=>{
    // 100 ms of 22,050 Hz stereo 16-bit is 8820 bytes and 4800 frames at the
    // output's 48 kHz: a caller that carries the figure into an arithmetic built
    // on frames (the DirectShow film sync, `PlaySound`'s loop) got a number
    // nearly double what it means when the answer was bytes.
    const format = { sampleRate: 22050, channels: 2, bitsPerSample: 16 };
    const pcm = pcm16(new Array(2205 * 2).fill(1000)); // 100 ms, stereo
    const frames = createMixer({ made: soundMemory() }).open(format).write(pcm);
    // A flat ratio, not the real resampler, which holds a fractional frame
    // back at the tail for the seam.
    assert.ok(Math.abs(frames - 4800) <= 5, `${frames} frames for 100 ms`);
});
test('with a shared table, a fallback track\'s write() also answers in output frames', ()=>{
    const mixer = createMixer({ made: soundMemory() });
    for (let i = 0; i < SLOTS; i++)
    {
        mixer.open(DIRECT);
    }
    const format = { sampleRate: 22050, channels: 2, bitsPerSample: 16 };
    const fallback = mixer.open(format);
    assert.equal(fallback.slot, -1, 'the assumption under this test: no free slot left');

    const pcm = pcm16(new Array(2205 * 2).fill(1000));
    const frames = fallback.write(pcm);
    const expected = Math.round(pcm.length / 4 * mixer.sampleRate / format.sampleRate);
    assert.equal(frames, expected,
        `a fallback track counted in bytes rather than frames: ${frames}`);
});

test('a mixer that attaches to a table it did not open sweeps every inherited slot', ()=>{
    // A process replacement, not a device replacement: the parent's track
    // objects are gone, but nothing else was ever going to mark their slots
    // CLOSING. Without the sweep, every slot the parent had open is
    // permanently lost -- the child can never reuse it, however many
    // buffers the program that survives the replacement opens and closes.
    const parent = begun(createMixer({ made: soundMemory() }));
    for (let i = 0; i < SLOTS; i++)
    {
        parent.open(DIRECT);
    }

    const child = createMixer({ made: soundMemory(), memory: parent.memory });
    assert.equal(child.open(DIRECT).slot, -1,
        'the sweep closes the inherited slots; the reader has not freed them yet');

    // Only the reader (resampleInto, standing in for the worklet) frees a
    // closed slot, exactly as it does for a track this same machine closed.
    for (let slot = 0; slot < SLOTS; slot++)
    {
        slotView(child, slot).play();
    }

    const reused = child.open(DIRECT);
    assert.notEqual(reused.slot, -1,
        'the reader freed an inherited slot, and the child reused it');
});

test('with a shared table, a backlog drop does not let write() overrun what the reader has not '
    + 'read', ()=>{
    // write()'s room must be sized against what the reader consumed alone. DROP_TO is only the
    // reader's next instruction and does not take effect until the reader's
    // next block, so sizing room against it (as if the ring were already
    // empty) lets a write land on bytes the reader may still be mid-block
    // on -- a torn block, heard as a click, once per drop.
    const mixer = createMixer({ made: soundMemory() });
    const track = mixer.open(DIRECT); // the direct-copy path: 4 bytes/frame

    const quarter = SLOT_BYTES / 4;
    track.write(pcm16(new Array(3 * quarter / 2).fill(1000))); // three quarters full
    track.reset(); // DROP_TO catches up; the reader's consumed count does not move

    // Sized as though the ring were now empty, this would fit whole.
    track.write(pcm16(new Array(quarter / 2 + 100).fill(2000)));

    const { ring } = slotView(mixer, track.slot);
    const written = ring.written();
    const read = ring.consumed();
    assert.ok(written - read <= SLOT_BYTES,
        `write() let the ring hold ${written - read} bytes queued, more than its `
                + `${SLOT_BYTES}`);
});

test('with a shared table, a film\'s owed-ms arithmetic does not inflate: write() and played() '
    + 'agree in one unit', ()=>{
    // app.js's film sync computes `owed = written - track.played()` in output
    // frames and turns it into milliseconds. Before this fix `write()`
    // answered in bytes: for a 22,050 Hz stereo film, `owed` grew by roughly
    // `bytesPerFrame * filmRate / outputRate` per real second (about 837 ms/s)
    // and the picture crawled at a fraction of real speed for the whole
    // cinematic. One second of sound, fully played, must leave `owed` near 0.
    const mixer = createMixer({ made: soundMemory() });
    const track = mixer.open({ sampleRate: 22050, channels: 2, bitsPerSample: 16 });

    let written = 0;
    // Ten 100 ms buffers, as app.js's showVideoFrame hands over one per tick.
    for (let i = 0; i < 10; i++)
    {
        written += track.write(pcm16(new Array(2205 * 2).fill(1000)));
    }
    // Stand in for the audio thread having genuinely played all of it: one
    // second of sound resampled to the output's 48 kHz is 48,000 output
    // frames, the true figure `played()` would show -- computed here from the
    // output rate, not from `written`, so this does not tautologically agree
    // with whatever unit `write()` happens to be using.
    const { device } = slotView(mixer, track.slot);
    device.set(MIXED_FRAMES, mixer.sampleRate);

    const owed = Math.max(0, written - track.played());
    assert.ok(owed <= 5, `owed ${owed} output frames after a second fully played -- ` +
        'the film and its sound would be running at different speeds');
});

test('with a shared table, reset() restarts playedBytes() at zero, the way waveOutReset expects',
    ()=>{
        const mixer = createMixer({ made: soundMemory() });
        const track = mixer.open(DIRECT);
        track.write(pcm16([1000, 1000, 2000, 2000]));

        const { ring } = slotView(mixer, track.slot);
        ring.consume(ring.available()); // the reader consumed it
        assert.ok(track.playedBytes() > 0, 'the assumption under this test');

        track.reset();
        assert.equal(track.playedBytes(), 0,
            'what played before the reset is not owed to whatever comes after it');
    });

test('with a shared table, a short write drops what does not fit rather than queuing it '
    + 'for later', ()=>{
    // Unlike the engine ring's write(), whose only caller re-offers exactly
    // what a short write left over, this slot's only caller (`module.js`'s
    // `feedBuffers`) does not: a range drainPlayed() hands over is already in
    // the past by the time it is offered, so there is nothing later to offer
    // it again to. SLOT_BYTES is a second, harder cap behind the 200 ms
    // backlog policy, and what does not fit past it is dropped, not queued.
    const mixer = createMixer({ made: soundMemory() });
    const track = mixer.open(DIRECT);

    const almostFull = pcm16(new Array((SLOT_BYTES - 8) / 2).fill(1000));
    const firstTaken = track.write(almostFull);
    assert.ok(firstTaken > 0, 'the assumption under this test');

    // Only 8 bytes of room are left; this offers 20.
    track.write(pcm16([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));

    const { ring } = slotView(mixer, track.slot);
    assert.equal(ring.written(), almostFull.length + 8,
        'only the room available fit; the remainder was dropped, not queued for a later write');
});

test('a voice written in sequence while it plays is a stream, and a jump moves it on', ()=>{
    const mixer = createMixer({ made: soundMemory() });
    const voice = mixer.openVoice({ ...DIRECT, bytes: 4000 });
    assert.ok(voice);
    const { engine } = slotView(mixer, voice.slot);
    const streaming = ()=>(engine.look()[STREAM] !== 0 ? 1 : 0);
    voice.play(true);
    voice.wrote(0, 4000);
    assert.equal(streaming(), 0, 'a buffer rewritten once is not one');
    voice.wrote(0, 400);
    assert.equal(streaming(), 1);
    assert.equal(engine.look()[FRESH], 400);
    voice.wrote(1000, 400);
    assert.equal(engine.look()[FRESH], 1400, 'a jump ahead moves it on');
    voice.wrote(0, 100);
    assert.equal(engine.look()[FRESH], 1400, 'and it never moves back');
    voice.play(true);
    assert.equal(streaming(), 0, 'Play ends a stream');
});

test('a voice written whole again and again while it plays is no stream', ()=>{
    // Locked whole every few tens of milliseconds, to mix into part of it:
    // counted as a stream written to the end of the lap, the device waited
    // silent at every turn of the circle -- a tick a lap.
    const mixer = createMixer({ made: soundMemory() });
    const voice = mixer.openVoice({ ...DIRECT, bytes: 4000 });
    assert.ok(voice);
    const { engine } = slotView(mixer, voice.slot);
    const streaming = ()=>(engine.look()[STREAM] !== 0 ? 1 : 0);
    voice.play(true);
    for (let write = 0; write < 5; write++)
    {
        voice.wrote(0, 4000);
        assert.equal(streaming(), 0);
    }
    voice.wrote(0, 400);
    voice.wrote(400, 400);
    assert.equal(streaming(), 1, 'written in pieces after, it is one');
    voice.wrote(0, 4000);
    assert.equal(streaming(), 0, 'and a whole write ends it');
});

/**
 * The arena's spans of a mixer's table as the run opens them where the table
 * names them, and where a voice's mirror lies in the run's memory.
 *
 * @param {any} mixer
 */
const arenaOf = mixer=>{
    const { arenaAt, arenaStart } = tableViews(mixer.table);
    return {
        spans: soundRun.spansAt(arenaAt),
        /** @param {any} owner @param {{ slot: number }} voice */
        at: (owner, voice)=>arenaStart + slotView(owner, voice.slot).engine.look()[BASE],
    };
};

test('the arena is Cellar spans: the run\'s spans where the table names them see every voice, a'
    + ' mixer beside another places its own there with nothing lent, and each gives its back', ()=>{
    // Two processes at once on one thread: a child started beside its parent
    // is not the parent's replacement, and the parent goes on playing.
    const voice = { ...DIRECT, bytes: 4096 };
    const parent = createMixer({ made: soundMemory() });
    const arena = arenaOf(parent);
    const before = arena.spans.figures().usedBytes;
    const theirs = /** @type {any} */ (parent.openVoice(voice));
    const child = createMixer({ memory: parent.memory, run: soundRun, beside: true });
    const state = (/** @type {number} */ slot)=>slotView(parent, slot).engine.look()[STATE];
    assert.equal(state(theirs.slot), STATE_OPEN, 'the parent\'s voice still plays');

    const mine = /** @type {any} */ (child.openVoice(voice));
    assert.ok(mine, 'the child placed its voice in the arena, nothing lent it');
    assert.notEqual(mine.slot, theirs.slot);
    const childAt = arena.at(child, mine);
    const parentAt = arena.at(parent, theirs);
    for (const at of [parentAt, childAt])
    {
        assert.equal(arena.spans.holds(at), true, 'a voice\'s mirror is a span of the arena');
        assert.equal(arena.spans.ownerOf(at), soundRun.identity.id, 'this thread\'s');
        assert.ok(arena.spans.lengthOf(at) >= voice.bytes, 'as long as the buffer');
    }
    assert.ok(childAt >= parentAt + voice.bytes || childAt + voice.bytes <= parentAt,
        'the child\'s mirror nowhere in the parent\'s');

    child.close();
    assert.equal(state(mine.slot), STATE_CLOSED, 'what the child held goes with it');
    assert.equal(state(theirs.slot), STATE_OPEN, 'and the parent\'s does not');
    slotView(child, mine.slot).play();
    parent.settle();
    assert.equal(arena.spans.holds(childAt), false, 'its span given back once the device freed it');
    assert.equal(arena.spans.holds(parentAt), true);
    theirs.close();
    slotView(parent, theirs.slot).play();
    parent.settle();
    assert.equal(arena.spans.figures().usedBytes, before, 'every span back once both closed');
});

/**
 * One slot played alone by the device for a block, as the worklet plays it:
 * what it produced, and whether anything of it reached the block.
 *
 * @param {import('./mix.js').PlayedTable} played @param {number} slot
 */
const playAlone = (played, slot)=>{
    const block = new Float32Array(128 * 2);
    const produced = resampleInto(played.slots[slot], played.claims, block, 128, played.arena,
        48000);
    return { produced, heard: block.some(sample=>sample !== 0) };
};

for (const [way, end] of /** @type {[string, (mixer: any, voice: any) => void][]} */ ([
    ['closed', (mixer, voice)=>voice.close()],
    ['let go of by a process replaced', mixer=>mixer.letGo()],
]))
{
    test(`a voice ${way} keeps its mirror until the device freed its slot, and a voice placed in`
        + ' its bytes after is never read through the old slot', ()=>{
        const voice = { ...DIRECT, bytes: 4096 };
        const old = begun(createMixer({ made: soundMemory() }));
        const arena = arenaOf(old);
        const played = playedTable(old.table);
        const before = arena.spans.figures().usedBytes;
        const playing = /** @type {any} */ (old.openVoice(voice));
        playing.writeMade(0, voice.bytes, filled(0x10));
        playing.play(true);
        assert.equal(playAlone(played, playing.slot).heard, true, 'it plays');
        const at = arena.at(old, playing);

        end(old, playing);
        const other = createMixer({ memory: old.memory, run: soundRun, beside: true });
        const early = /** @type {any} */ (other.openVoice(voice));
        assert.equal(arena.spans.holds(at), true, 'its mirror still placed: the device reads it');
        const earlyAt = arena.at(other, early);
        assert.ok(earlyAt >= at + voice.bytes || earlyAt + voice.bytes <= at,
            'a voice placed meanwhile lies elsewhere');
        early.close();

        assert.deepEqual(playAlone(played, playing.slot), { produced: 0, heard: false },
            'the device finds its slot closed, and frees it');
        playAlone(played, early.slot);
        other.settle();
        assert.equal(arena.spans.figures().usedBytes, before, 'both mirrors back once freed');

        const next = /** @type {any} */ (other.openVoice(voice));
        assert.equal(arena.at(other, next), at, 'the next voice placed in its bytes');
        next.writeMade(0, voice.bytes, filled(0x70));
        next.play(true);
        if (next.slot !== playing.slot)
        {
            assert.deepEqual(playAlone(played, playing.slot), { produced: 0, heard: false },
                'and never read through the old slot');
        }
        assert.equal(playAlone(played, next.slot).heard, true, 'only through its own');
        next.close();
    });
}

test('a mixer replaced writes no slot its successor swept: those are no longer its own', ()=>{
    const voice = { ...DIRECT, bytes: 4096 };
    const replaced = createMixer({ made: soundMemory() });
    const voices = [0, 1].map(()=>/** @type {any} */ (replaced.openVoice(voice)));
    // The successor stands first, sweeps them, and the device frees them.
    createMixer({ memory: replaced.memory, run: soundRun });
    const played = playedTable(replaced.table);
    const words = ()=>voices.map(one=>slotView(replaced, one.slot).engine.look()[GENERATION]);
    for (const one of voices)
    {
        playAlone(played, one.slot);
    }
    const swept = words();
    replaced.letGo();
    assert.deepEqual(words(), swept, 'a slot another may claim again is left as it is');
    assert.equal(replaced.diagnostics().voices, 0, 'its voices closed all the same');
});

test('a voice the arena has no room for is refused, and plays through a queue', ()=>{
    const mixer = createMixer({ made: soundMemory() });
    assert.equal(mixer.openVoice({ ...DIRECT, bytes: (16 << 20) + 1 }), null, 'past the arena');
    assert.equal(mixer.diagnostics().refusedVoices, 1);
    assert.equal(mixer.diagnostics().voices, 0, 'its slot released');
});

test('a mixer pumps its own fill, once a mix', ()=>{
    let fills = 0;
    const mixer = createMixer({ made: soundMemory(), fill: ()=>{
        fills++;
    } });
    mixer.open(DIRECT).write(pcm16([1, 2]));
    mixer.pump();
    mixer.pump();
    assert.equal(fills, 2);
});

test('a pump looks at the slots while a voice closed waits for the device, else ten times a second:'
    + ' the mirror goes back at the pump after it is freed, a thread\'s left behind within 100 ms',
t=>{
    let now = 1000;
    t.mock.method(performance, 'now', ()=>now);
    const voice = { ...DIRECT, bytes: 4096 };
    const mixer = begun(createMixer({ made: soundMemory() }));
    const other = createMixer({ memory: mixer.memory, run: soundRun, beside: true });
    const arena = arenaOf(mixer);
    const played = playedTable(mixer.table);
    const before = arena.spans.figures().usedBytes;
    const used = ()=>arena.spans.figures().usedBytes - before;
    const mine = /** @type {any} */ (mixer.openVoice(voice));
    const theirs = /** @type {any} */ (other.openVoice(voice));
    mine.close();
    mixer.pump();
    assert.ok(used() > voice.bytes, 'the device reads it still');
    playAlone(played, mine.slot);
    mixer.pump();
    assert.ok(used() >= voice.bytes && used() < 2 * voice.bytes, 'freed: back at the next pump');
    // Another mixer's, closed and freed, no pump of its own coming.
    theirs.close();
    playAlone(played, theirs.slot);
    let looks = 0;
    const load = Atomics.load;
    t.mock.method(Atomics, 'load', (/** @type {any} */ words, /** @type {number} */ at)=>{
        looks++;
        return load(words, at);
    });
    mixer.pump();
    assert.equal(looks, 1, 'the device\'s count alone: nothing waits, no slot looked at');
    now += 100;
    mixer.pump();
    assert.ok(looks >= 64);
    assert.equal(used(), 0);
});

test('the open tracks are counted without building the report', async()=>{
    // The run loop asks every turn whether a track is open, to look at the
    // device in time: through diagnostics() that was the whole report,
    // arrays and a string a track, each turn.
    const mixer = createMixer({ made: soundMemory() });
    assert.equal(mixer.tracks(), 0);
    const track = mixer.open(DIRECT);
    track.write(pcm16([1000, 1000]));
    assert.equal(mixer.tracks(), 1);
    assert.equal(mixer.tracks(), mixer.diagnostics().tracks);
    let open = 0;
    assert.ok(await bytesPerCall(()=>{
        open = mixer.tracks();
    }) < 4);
    assert.equal(open, 1);
});

test('a producer fills a slot without making a view for each write', async()=>{
    const mixer = createMixer({ made: soundMemory() });
    const track = mixer.open(DIRECT);
    const { ring } = slotView(mixer, track.slot);
    const fill = ()=>{};
    const made = await bytesPerCall(()=>{
        track.writeMade(64, fill);
        ring.consume(64);
    });
    assert.ok(made < 4, `${made} bytes a write`);
});

test('direct slot production rounds once, even on wrap, and cancels a failed fill', ()=>{
    const mixer = createMixer({ made: soundMemory() });
    const track = mixer.open(DIRECT);
    const { ring, pcm } = slotView(mixer, track.slot);
    const end = pcm.length - 1;
    track.write(new Uint8Array(end));
    ring.consume(end);
    assert.throws(()=>track.writeMade(6, (offset, bytes, dst, at)=>{
        if (offset > 0)
        {
            throw new Error('second part');
        }
        dst.fill(42, at, at + bytes);
    }), /second part/);
    assert.equal(ring.available(), 0);
    const frames = track.writeMade(6, (offset, bytes, dst, at)=>{
        for (let i = 0; i < bytes; i++)
        {
            dst[at + i] = offset + i;
        }
    }, 17);
    assert.equal(frames, 2);
    assert.equal(ring.available(), 6);
    assert.deepEqual([pcm[end], ...pcm.subarray(0, 5)], [17, 18, 19, 20, 21, 22]);
    assert.equal(track.writeMade(pcm.length, (_, bytes, dst, at)=>dst.fill(8, at, at + bytes)),
        Math.round((pcm.length - 6) / 4));
    assert.equal(pcm[end], 17, 'the unread bytes survive a short write');
    assert.equal(ring.available(), pcm.length);
});

/**
 * A program that writes as it is told there is room, `ms` of the clock in steps of 5: what it
 * saw played, held to the clock and never back. `each` runs at every step.
 *
 * @param {any} track @param {{ at: number }} time @param {number} ms
 * @param {(step: number) => void} [each]
 */
function writesAsRoomComes(track, time, ms, each = ()=>{}){
    const block = new Uint8Array(480 * 4).fill(1);
    let last = track.playedBytes();
    const began = last;
    for (let step = 0; step < ms / 5; step++)
    {
        each(step);
        while (track.capacityFrames - track.pending() >= 480 && track.room() >= block.length)
        {
            track.write(block);
        }
        time.at += 5;
        const played = track.playedBytes();
        assert.ok(played >= last, `back from ${last} to ${played}`);
        last = played;
    }
    return (last - began) / (48000 * 4) * 1000;
}

/** Every slot of `mixer` held but none played. @param {any} mixer */
const allHeld = mixer=>Array.from({ length: SLOTS }, ()=>mixer.open(DIRECT));

test('a track with no slot plays by the clock, says it is not heard, and takes a slot that is let'
    + ' go of', ()=>{
    const time = { at: 1000 };
    /** @type {string[]} */
    const said = [];
    const mixer = createMixer({ made: soundMemory(), now: ()=>time.at,
        divergence: (detail, severity)=>said.push(`${severity}: ${detail}`) });
    const played = playedTable(mixer.table);
    const block = new Float32Array(240 * 2);
    // A device that runs, 5 ms a step.
    const device = ()=>{
        mixBlock(played, block, 240);
        mixer.pump();
    };
    const aSecond = ()=>{
        for (let step = 0; step < 200; step++)
        {
            time.at += 5;
            device();
        }
    };
    const others = allHeld(mixer);
    const track = mixer.open(DIRECT);
    const second = mixer.open(DIRECT);
    assert.equal(track.slot, -1);
    assert.equal(said.length, 1, 'once, not at every open');
    assert.match(said[0], /^loss: a sound is played by the clock and not heard: every slot/);
    const ms = writesAsRoomComes(track, time, 1000, device);
    assert.ok(ms >= 990 && ms <= 1000, `${ms} ms of sound in a second`);
    // What it was not written it did not play, and a pause saves up nothing.
    aSecond();
    assert.equal(track.pending(), 0);
    track.paused = true;
    track.write(new Uint8Array(4800));
    const held = track.playedBytes();
    aSecond();
    assert.equal(track.playedBytes(), held);
    track.paused = false;
    assert.equal(track.playedBytes(), held);
    assert.equal(mixer.diagnostics().silentTracks, 2);
    others[7].close();
    // The changeover is within the lead a slot's track is credited (`DEVICE_LEAD_MS`).
    const over = writesAsRoomComes(track, time, 1000, device);
    assert.ok(over >= 900 && over <= 1000 + DEVICE_LEAD_MS, `${over} ms in a second`);
    assert.ok(track.slot >= 0 && !track.silent);
    assert.equal(mixer.diagnostics().silentTracks, 1, 'the second waits for another');
    device();
    assert.ok(block.some(sample=>sample !== 0), 'heard');
    second.close();
});

test('while the device takes nothing its tracks play by the clock, from there on by the device'
    + ' again, neither ahead of the clock nor back', ()=>{
    const time = { at: 1000 };
    /** @type {string[]} */
    const said = [];
    const mixer = createMixer({ made: soundMemory(), now: ()=>time.at,
        divergence: (detail, severity)=>said.push(`${severity}: ${detail}`) });
    const played = playedTable(mixer.table);
    const block = new Float32Array(240 * 2);
    const track = mixer.open(DIRECT);
    assert.ok(track.slot >= 0);
    // A page nobody has clicked: no block is asked for.
    const still = writesAsRoomComes(track, time, 2000, ()=>mixer.pump());
    assert.ok(still >= 1400 && still <= 2000, `${still} ms in two seconds: stood half of one`);
    assert.equal(said.length, 1);
    assert.match(said[0], /the sound device takes nothing/);
    const device = ()=>{
        mixBlock(played, block, 240);
        mixer.pump();
    };
    const heard = writesAsRoomComes(track, time, 1000, device);
    assert.ok(heard >= 900 && heard <= 1000 + DEVICE_LEAD_MS, `${heard} ms in a second`);
    assert.equal(track.silent, false);
    assert.ok(block.some(sample=>sample !== 0), 'heard');
});

test('a device that plays is not taken for one that stands where the program\'s clock leaps', ()=>{
    // The clock catches up in one step with what it was not credited, as the program idles.
    const time = { at: 1000 };
    let host = 50;
    /** @type {string[]} */
    const said = [];
    const mixer = createMixer({ made: soundMemory(), now: ()=>time.at, deviceNow: ()=>host,
        divergence: detail=>said.push(detail) });
    const played = playedTable(mixer.table);
    const block = new Float32Array(240 * 2);
    mixBlock(played, block, 240);
    const track = mixer.open(DIRECT);
    mixer.pump();
    track.write(new Uint8Array(4800 * 4).fill(1));
    time.at += 600;
    mixer.pump();
    assert.equal(track.silent, false);
    assert.equal(track.pending(), 4800, 'what was queued is there to be heard');
    assert.deepEqual(said, []);
    // By the host's clock it stands: half a second without a block.
    host += 600;
    mixer.pump();
    track.pending();
    assert.equal(track.silent, true);
});

test('a queue that runs dry and goes on is a gap, told with who held the thread; silence, an end'
    + ' and a pause are none', ()=>{
    let host = 1000;
    const mixer = createMixer({ made: soundMemory(), now: ()=>host, deviceNow: ()=>host,
        ranIn: ms=>`main:${Math.round(ms)}` });
    const played = playedTable(mixer.table);
    const block = new Float32Array(480 * 2);
    /** @param {number} blocks  10 ms each @param {boolean} [pumped] */
    const device = (blocks, pumped = true)=>{
        for (let at = 0; at < blocks; at++)
        {
            host += 10;
            mixBlock(played, block, 480);
            pumped && mixer.pump();
        }
    };
    const told = ()=>{
        const { queueGaps, queueGapMs, longestGapMs, pauses, longestPauseMs, longestUnpumpedMs,
            gapsTold } = mixer.diagnostics();
        return { queueGaps, queueGapMs, longestGapMs, pauses, longestPauseMs, longestUnpumpedMs,
            gapsTold };
    };
    const sound = (/** @type {number} */ ms)=>new Uint8Array(ms * 48 * 4).fill(1);
    const none = { queueGaps: 0, queueGapMs: 0, longestGapMs: 0, pauses: 0, longestPauseMs: 0,
        longestUnpumpedMs: 10, gapsTold: [] };
    device(20);
    const track = mixer.open(DIRECT);
    device(20);
    // Its first sound, and the end of it.
    track.write(sound(100));
    device(30);
    assert.deepEqual(told(), none, 'silence, a lead waited for, and an end');
    assert.ok(mixer.diagnostics().starvedBlocks > 50, 'which the starved blocks count');
    track.reset();
    track.write(sound(100));
    device(5);
    // Held for 300 ms: 50 of them are queued, and the lead is there at once.
    device(30, false);
    track.write(sound(200));
    device(1);
    assert.deepEqual(told(), { ...none, queueGaps: 1, queueGapMs: 250, longestGapMs: 250,
        longestUnpumpedMs: 310, gapsTold: ['1.1 s: 1 of 250 ms, 310 ms the longest unpumped; ran'
            + ' main:560'] });
    // Paused by the program with nothing left, and gone for longer than a gap.
    device(19);
    track.paused = true;
    device(10);
    track.paused = false;
    track.write(sound(100));
    device(10);
    assert.equal(told().queueGaps, 1);
    device(120);
    track.write(sound(100));
    device(2);
    assert.deepEqual([told().queueGaps, told().pauses, told().longestPauseMs], [1, 1, 1200]);
});

test('a slot closed before the device has begun is free at once, and never the device\'s to free'
    + ' once another holds it', ()=>{
    const mixer = createMixer({ made: soundMemory() });
    const voice = { sampleRate: 48000, channels: 2, bitsPerSample: 16, bytes: 0x10000 };
    const whole = mixer.diagnostics().arenaFree;
    for (let round = 0; round < 3; round++)
    {
        allHeld(mixer).forEach(track=>track.close());
        Array.from({ length: SLOTS }, ()=>mixer.openVoice(voice)).forEach(one=>one?.close());
    }
    const held = allHeld(mixer);
    assert.ok(held.every(track=>track.slot >= 0));
    assert.equal(mixer.diagnostics().arenaFree, whole, 'the voices\' copies given back');
    held.forEach(track=>track.write(new Uint8Array(4800 * 4).fill(1)));
    // The device begins: it finds slots closed and opened again, and frees none of them.
    const played = playedTable(mixer.table);
    const block = new Float32Array(240 * 2);
    mixBlock(played, block, 240);
    assert.equal(mixer.diagnostics().slotsHeld, SLOTS);
    assert.ok(block.some(sample=>sample !== 0));
    // From here on a slot closed may be read this moment: the device frees it.
    held[3].close();
    assert.equal(mixer.open(DIRECT).slot, -1);
    mixBlock(played, block, 240);
    assert.equal(mixer.open(DIRECT).slot, held[3].slot);
});

test('a program that opened and closed as many tracks as there are slots while the device stood'
    + ' is heard once it goes on', ()=>{
    const time = { at: 1000 };
    const mixer = createMixer({ made: soundMemory(), now: ()=>time.at });
    begun(mixer);
    allHeld(mixer).forEach(track=>track.close());
    const track = mixer.open(DIRECT);
    assert.equal(track.slot, -1, 'the device alone frees a slot it may be reading');
    assert.deepEqual([mixer.diagnostics().tracks, mixer.diagnostics().slotsHeld], [1, SLOTS]);
    const played = playedTable(mixer.table);
    const block = new Float32Array(240 * 2);
    writesAsRoomComes(track, time, 500, ()=>{
        mixBlock(played, block, 240);
        mixer.pump();
    });
    assert.ok(track.slot >= 0 && !track.silent);
    assert.ok(block.some(sample=>sample !== 0));
    assert.equal(mixer.diagnostics().slotsHeld, 1);
});
