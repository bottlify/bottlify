/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { soundMemory } from '../../audio/output/sound.fixture.js';
import { bytesMadeIn } from '../../graphics/opengl/allocation-by-file.fixture.js';
import { guestOver } from '../common/guest.fixture.js';
import { createWinmmFunctions } from './functions.js';
import { createWaveNotifier } from './notify.js';
import { argBytesOf } from '../../../system/signature.js';

const MM_WOM_OPEN = 0x3bb;
const MM_WOM_CLOSE = 0x3bc;
const MM_WOM_DONE = 0x3bd;

const CALLBACK_WINDOW = 0x00010000;
const CALLBACK_THREAD = 0x00020000;
const CALLBACK_FUNCTION = 0x00030000;
const CALLBACK_EVENT = 0x00050000;
const WHDR_PREPARED = 0x00000002;

/** 44.1 kHz, 16 bit, stereo: 176400 bytes a second, which is the arithmetic below. */
const BYTES_PER_SECOND = 176400;

/** Somewhere for the guest's structures to live, and a clock we move by hand. */
function machine(){
    const memory = new Uint8Array(0x11000);
    let clock = 1000;
    /** @type {any[]} */
    const notices = [];

    const host = /** @type {import('./functions.js').WinmmHost} */ ({
        guest: guestOver(memory),
        now: ()=>clock,
        /** @param {any} notice */
        notify: notice=>{
            notices.push(notice);
        },
    });

    /** @param {number} at @param {number} value */
    const put32 = (at, value)=>memory.set(new Uint8Array([
        value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff,
    ]), at);
    /** @param {number} at */
    const get32 = at=>(memory[at] | memory[at + 1] << 8
        | memory[at + 2] << 16 | memory[at + 3] << 24) >>> 0;

    const engine = /** @type {any} */ (createWinmmFunctions(host));

    return {
        memory, host, notices, put32, get32,
        winmm: engine.table,
        /** What the machine's driver does from outside any guest call. */
        pulse: ()=>engine.tick(),
        /** @returns {any[]} */
        report: ()=>engine.diagnostics(),
        /** @param {number} ms */
        tick: ms=>{
            clock += ms;
        },
        /** Only the buffer-came-back ones; open and close are notices too. */
        done: ()=>notices.filter((/** @type {any} */ n)=>n.message === MM_WOM_DONE),
        at: ()=>clock,
    };
}

/** A WAVEFORMATEX at 0x100 and an opened device. @param {any} m */
function opened(m, flags = 0, callback = 0){
    m.put32(0x100, 1 | 2 << 16); // wFormatTag = PCM, nChannels = 2
    m.put32(0x104, 44100);
    m.put32(0x108, BYTES_PER_SECOND);
    m.put32(0x10c, 4 | 16 << 16); // nBlockAlign, wBitsPerSample

    // A callback form is owed MM_WOM_OPEN, and delivering that means running
    // guest code -- so the answer may be a promise. The handle is written
    // before either way, which is the point of the ordering.
    const answer = m.winmm.waveOutOpen.handler([0x200, 0, 0x100, callback, 0x1234, flags]);
    assert.ok(answer === 0 || typeof answer?.then === 'function', 'the device opened');
    return m.get32(0x200);
}

/**
 * A prepared WAVEHDR at `at`, over `length` bytes.
 *
 * @param {any} m @param {number} device @param {number} at @param {number} length
 */
function header(m, device, at, length){
    m.put32(at + 0, 0x800); // lpData, which nothing here reads
    m.put32(at + 4, length);
    m.put32(at + 16, 0); // dwFlags
    assert.equal(m.winmm.waveOutPrepareHeader.handler([device, at, 32]), 0);
    return at;
}

const WHDR_DONE = 1;
const WHDR_INQUEUE = 16;


/**
 * The audio thread reading a mixer's track table, as the worklet does: `frames`
 * output frames mixed from every slot, which moves the cursors the program waits on.
 *
 * @param {any} mixer
 */
async function deviceOf(mixer){
    const mix = await import('../../audio/output/mix.js');
    const played = mix.playedTable(mixer.table);
    return {
        /** @param {number} frames */
        read(frames){
            const out = new Float32Array(frames * 2);
            mix.mixBlock(played, out, frames);
            return out;
        },
    };
}

const TIMERR_NOCANDO = 97;

test('the clock a frame loop reads is the guest\'s own', ()=>{
    const m = machine();
    assert.equal(m.winmm.timeGetTime.handler([]), 1000);
    m.tick(250);
    assert.equal(m.winmm.timeGetTime.handler([]), 1250,
        'it moves with the guest, not with the host');
});

test('a timer period is granted from a millisecond up, ended as often as begun, and the clock '
    + 'counts milliseconds with it and without', ()=>{
    const m = machine();
    const { timeBeginPeriod: begin, timeEndPeriod: end, timeGetTime } = m.winmm;
    m.tick(20);
    assert.equal(timeGetTime.handler([]), 1020);
    assert.equal(begin.handler([0]), TIMERR_NOCANDO);
    assert.equal(end.handler([0]), TIMERR_NOCANDO);
    assert.equal(end.handler([1]), TIMERR_NOCANDO, 'nobody began it');
    assert.equal(begin.handler([1]), 0);
    assert.equal(end.handler([2]), TIMERR_NOCANDO, 'another period');
    assert.equal(end.handler([1]), 0);
    assert.equal(end.handler([1]), TIMERR_NOCANDO);
    assert.equal(end.handler([16]), 0, 'the tick and longer: nothing to hold');
    for (let held = 0; held < 0xffff; held++)
    {
        begin.handler([1]);
    }
    assert.equal(begin.handler([1]), TIMERR_NOCANDO, 'held as often as it may be');
    assert.equal(timeGetTime.handler([]), 1020);
});

test('a buffer just written is queued, and is not yet done', ()=>{
    // The whole contract: a program refills on WHDR_DONE and on nothing else,
    // so a buffer that comes back the instant it was written makes it spin.
    const m = machine();
    const device = opened(m);
    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10); // 100 ms of audio

    assert.equal(m.winmm.waveOutWrite.handler([device, at, 32]), 0);
    assert.equal(m.get32(at + 16) & WHDR_INQUEUE, WHDR_INQUEUE);
    assert.equal(m.get32(at + 16) & WHDR_DONE, 0, 'not done the moment it arrived');
});

test('a buffer comes back after the time its own bytes take', ()=>{
    const m = machine();
    const device = opened(m);
    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, at, 32]);

    m.tick(50);
    m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.equal(m.get32(at + 16) & WHDR_DONE, 0, 'half way through, still playing');

    m.tick(60);
    m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.equal(m.get32(at + 16) & WHDR_DONE, WHDR_DONE);
    assert.equal(m.get32(at + 16) & WHDR_INQUEUE, 0, 'and the device has let it go');
    assert.equal(m.done().length, 1, 'the caller was told once');
    assert.equal(m.done()[0].param, at, 'and told which buffer');
});

test('the cursor does not run while nothing is queued', ()=>{
    // A device that kept counting through silence would hand back the next
    // buffer written to it instantly, and the program would spin.
    const m = machine();
    const device = opened(m);
    m.tick(10000);

    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, at, 32]);
    m.tick(1);
    m.winmm.waveOutGetID.handler([device, 0x210]);

    assert.equal(m.get32(at + 16) & WHDR_DONE, 0,
        'ten seconds of silence bought the buffer nothing');
});

test('a drained device does not keep counting', ()=>{
    // The position is what a program polls to decide how far ahead to write. A
    // device that kept counting through silence would report a cursor running
    // away from a queue that is empty; it stands at what was written, as
    // winmm's wave tests read it after a whole queue has played.
    const m = machine();
    const device = opened(m);
    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, at, 32]);

    m.put32(0x220, 4);
    m.tick(200);
    m.winmm.waveOutGetPosition.handler([device, 0x220, 12]);
    assert.equal(m.get32(0x220 + 4), BYTES_PER_SECOND / 10, 'everything queued has been played');

    m.tick(5000);
    m.winmm.waveOutGetPosition.handler([device, 0x220, 12]);
    assert.equal(m.get32(0x220 + 4), BYTES_PER_SECOND / 10,
        'and five seconds of silence added nothing');

    m.winmm.waveOutReset.handler([device]);
    m.winmm.waveOutGetPosition.handler([device, 0x220, 12]);
    assert.equal(m.get32(0x220 + 4), 0, 'a reset starts it again');
});

test('the position counts across buffers, in bytes or samples and in bytes otherwise', ()=>{
    // winmm's wave tests: TIME_SAMPLES is answered in samples, TIME_MS,
    // TIME_SMPTE, TIME_MIDI and TIME_TICKS in bytes with wType saying so, and
    // an MMTIME a byte short is MMSYSERR_ERROR.
    const m = machine();
    const device = opened(m);
    const first = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    const second = header(m, device, 0x340, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, first, 32]);
    m.winmm.waveOutWrite.handler([device, second, 32]);
    m.tick(150);

    m.put32(0x220, 4);
    assert.equal(m.winmm.waveOutGetPosition.handler([device, 0x220, 11]), 1, 'MMSYSERR_ERROR');
    assert.equal(m.winmm.waveOutGetPosition.handler([device, 0x220, 13]), 0);
    assert.equal(m.get32(0x220), 4);
    assert.equal(m.get32(0x224), BYTES_PER_SECOND * 15 / 100, 'into the second buffer');

    m.put32(0x220, 2);
    m.winmm.waveOutGetPosition.handler([device, 0x220, 12]);
    assert.equal(m.get32(0x220), 2, 'TIME_SAMPLES');
    assert.equal(m.get32(0x224), BYTES_PER_SECOND * 15 / 100 / 4, 'four bytes a sample frame');

    for (const unit of [1, 8, 0x10, 0x20])
    {
        m.put32(0x220, unit);
        m.winmm.waveOutGetPosition.handler([device, 0x220, 12]);
        assert.equal(m.get32(0x220), 4, `unit ${unit} is answered in bytes`);
        assert.equal(m.get32(0x224), BYTES_PER_SECOND * 15 / 100);
    }
});

test('preparing a header starts it afresh, and a prepared one is left alone', ()=>{
    // winmm's wave tests set WHDR_DONE and WHDR_INQUEUE before preparing.
    const m = machine();
    const device = opened(m);
    m.put32(0x300 + 16, WHDR_DONE | WHDR_INQUEUE);
    assert.equal(m.winmm.waveOutPrepareHeader.handler([device, 0x300, 32]), 0);
    assert.equal(m.get32(0x300 + 16), WHDR_PREPARED);
    m.put32(0x300 + 16, WHDR_PREPARED | WHDR_INQUEUE);
    assert.equal(m.winmm.waveOutPrepareHeader.handler([device, 0x300, 32]), 0);
    assert.equal(m.get32(0x300 + 16), WHDR_PREPARED | WHDR_INQUEUE);
});

test('the capabilities answer for an open handle as for its device', ()=>{
    const m = machine();
    const device = opened(m);
    assert.equal(m.winmm.waveOutGetDevCapsA.handler([device, 0x10400, 52]), 0);
    assert.equal(m.winmm.waveOutGetDevCapsW.handler([device, 0x10400, 84]), 0);
});

test('two buffers come back in the order they were written', ()=>{
    const m = machine();
    const device = opened(m);
    const first = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    const second = header(m, device, 0x340, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, first, 32]);
    m.winmm.waveOutWrite.handler([device, second, 32]);

    m.tick(110);
    m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.equal(m.get32(first + 16) & WHDR_DONE, WHDR_DONE);
    assert.equal(m.get32(second + 16) & WHDR_DONE, 0);

    m.tick(110);
    m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.equal(m.get32(second + 16) & WHDR_DONE, WHDR_DONE);
    assert.deepEqual(m.done().map((/** @type {any} */ n)=>n.param), [first, second]);
});

test('an unprepared buffer is refused, and a queued one cannot be unprepared', ()=>{
    // Preparing is what tells the caller its memory is about to be read by
    // something else; unpreparing while queued takes it back too early.
    const m = machine();
    const device = opened(m);
    m.put32(0x300 + 4, 1024);
    m.put32(0x300 + 16, 0);

    assert.equal(m.winmm.waveOutWrite.handler([device, 0x300, 32]), 34,
        'WAVERR_UNPREPARED');

    header(m, device, 0x300, BYTES_PER_SECOND);
    m.winmm.waveOutWrite.handler([device, 0x300, 32]);
    assert.equal(m.winmm.waveOutUnprepareHeader.handler([device, 0x300, 32]), 33,
        'WAVERR_STILLPLAYING');
});

test('closing with buffers outstanding is refused, and reset returns them', ()=>{
    const m = machine();
    const device = opened(m);
    const at = header(m, device, 0x300, BYTES_PER_SECOND);
    m.winmm.waveOutWrite.handler([device, at, 32]);

    assert.equal(m.winmm.waveOutClose.handler([device]), 33,
        'a program closes, sees this, resets, and closes again');

    assert.equal(m.winmm.waveOutReset.handler([device]), 0);
    assert.equal(m.get32(at + 16) & WHDR_DONE, WHDR_DONE,
        'a buffer the program is waiting on has to arrive, or the wait never ends');
    assert.equal(m.winmm.waveOutClose.handler([device]), 0);
    assert.equal(m.winmm.waveOutClose.handler([device]), 5, 'and the handle is gone');
});

test('a paused device holds its buffers', ()=>{
    const m = machine();
    const device = opened(m);
    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, at, 32]);

    m.winmm.waveOutPause.handler([device]);
    m.tick(5000);
    m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.equal(m.get32(at + 16) & WHDR_DONE, 0);

    m.winmm.waveOutRestart.handler([device]);
    m.tick(110);
    m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.equal(m.get32(at + 16) & WHDR_DONE, WHDR_DONE);
});

test('a format query opens nothing', ()=>{
    const m = machine();
    m.put32(0x200, 0xdeadbeef);
    opened(m, 0x0001);
    assert.equal(m.get32(0x200), 0xdeadbeef, 'no handle was written');
});

test('the capabilities land on the fields a caller reads', ()=>{
    // MMVERSION is a UINT: the name starts at 8 and runs to dwFormats at 40.
    const m = machine();
    assert.equal(m.winmm.waveOutGetDevCapsA.handler([0, 0x10400, 52]), 0);
    assert.equal(m.memory[0x10400 + 44], 2, 'wChannels at 44');
    assert.notEqual(m.get32(0x10400 + 40), 0, 'dwFormats at 40');
    assert.equal(m.get32(0x10400 + 4), 0, 'the driver version is not the name');
    assert.equal(String.fromCharCode(...m.memory.slice(0x10408, 0x10411)), 'Bottlify ');
});

test('the device families this build does not have say so', ()=>{
    const m = machine();
    assert.equal(m.winmm.waveOutGetNumDevs.handler([]), 1);
    for (const name of ['waveInGetNumDevs', 'midiOutGetNumDevs', 'mixerGetNumDevs',
        'auxGetNumDevs', 'joyGetNumDevs'])
    {
        assert.equal(m.winmm[name].handler([]), 0, `${name} reports none`);
    }
    assert.equal(m.winmm.waveInOpen.handler([0, 0, 0, 0, 0, 0]), 2, 'BADDEVICEID');
    assert.equal(m.winmm.midiOutOpen.handler([0, 0, 0, 0, 0, 0]), 2);
    assert.equal(m.winmm.mciSendCommandA.handler([0, 0, 0, 0]), 257);
});

test('the capabilities of a device there is none of are BADDEVICEID, in both spellings', ()=>{
    // winmm's midi, mixer and capture tests: GetDevCaps and Open agree.
    const m = machine();
    for (const name of ['midiOutGetDevCapsA', 'midiOutGetDevCapsW', 'mixerGetDevCapsA',
        'mixerGetDevCapsW', 'waveInGetDevCapsW'])
    {
        assert.equal(m.winmm[name].handler([0xffffffff, 0x400, 0x40]), 2, name);
        assert.equal(argBytesOf(m.winmm[name]), 12, name);
    }
    assert.equal(m.winmm.midiStreamOpen.handler([0x400, 0x404, 1, 0, 0, 0]), 2);
    assert.equal(argBytesOf(m.winmm.midiStreamOpen), 24);
    assert.equal(m.winmm.midiStreamClose.handler([0x1234]), 5, 'INVALHANDLE');
});

test('waveOutGetDevCapsW names the device in UTF-16, the fields after it moved', ()=>{
    const m = machine();
    m.memory.fill(0xcc, 0x10400, 0x10400 + 84);
    assert.equal(m.winmm.waveOutGetDevCapsW.handler([0, 0x10400, 84]), 0);
    assert.equal(new TextDecoder('utf-16le').decode(m.memory.slice(0x10408, 0x10408 + 44)),
        'Bottlify Sound Adapter');
    assert.equal(m.memory[0x10400 + 76], 2, 'wChannels after the 32 WCHARs');
    assert.equal(m.winmm.waveOutGetDevCapsW.handler([1, 0x10400, 84]), 2);
});

test('a machine with no sound device - no room for its output - answers waveOutOpen'
    + ' MMSYSERR_NODRIVER; one with room opens it at the first', ()=>{
    const m = machine();
    let opens = 0;
    /** @type {any} */
    let output = null;
    Object.assign(m.host, { openOutput: ()=>{
        opens++;
        return output;
    } });
    m.put32(0x100, 1 | 2 << 16);
    m.put32(0x104, 44100);
    m.put32(0x108, BYTES_PER_SECOND);
    m.put32(0x10c, 4 | 16 << 16);
    m.put32(0x200, 0x77);
    assert.equal(m.winmm.waveOutOpen.handler([0x200, 0, 0x100, 0, 0, 0]), 6);
    assert.equal(m.get32(0x200), 0x77, 'no handle written');
    assert.equal(m.winmm.waveOutOpen.handler([0x200, 0, 0x100, 0, 0, 1]), 0,
        'a format asked about opens nothing');
    assert.equal(opens, 1);
    output = { open: ()=>null };
    assert.equal(m.winmm.waveOutOpen.handler([0x200, 0, 0x100, 0, 0, 0]), 0);
    assert.equal(opens, 2, 'asked again at the next open');
});

test('an open with no format is refused, and a mapped device knows it was the mapper\'s', ()=>{
    // winmm's wave tests: waveOutOpen with a NULL format is
    // MMSYSERR_INVALPARAM, and waveOutGetID of a device opened as WAVE_MAPPER
    // answers WAVE_MAPPER.
    const m = machine();
    assert.equal(m.winmm.waveOutOpen.handler([0x200, 0xffffffff, 0, 0, 0, 0]), 11);
    assert.equal(m.winmm.waveOutOpen.handler([0x200, 0xffffffff, 0, 0, 0, 1]), 11,
        'WAVE_FORMAT_QUERY too');
    m.put32(0x100, 1 | 2 << 16);
    m.put32(0x104, 44100);
    m.put32(0x108, BYTES_PER_SECOND);
    m.put32(0x10c, 4 | 16 << 16);
    assert.equal(m.winmm.waveOutOpen.handler([0x200, 0xffffffff, 0x100, 0, 0, 0]), 0);
    assert.equal(m.winmm.waveOutGetID.handler([m.get32(0x200), 0x210]), 0);
    assert.equal(m.get32(0x210), 0xffffffff);
    assert.equal(m.winmm.waveOutOpen.handler([0x200, 0, 0x100, 0, 0, 0]), 0);
    assert.equal(m.winmm.waveOutGetID.handler([m.get32(0x200), 0x210]), 0);
    assert.equal(m.get32(0x210), 0, 'and one opened by its id, that id');
});

test('a capability structure in memory nothing maps is refused, not written', ()=>{
    // winmm's wave tests pass NULL and 1 and expect MMSYSERR_INVALPARAM.
    const m = machine();
    for (const caps of [0, 1])
    {
        assert.equal(m.winmm.waveOutGetDevCapsA.handler([0, caps, 52]), 11);
        assert.equal(m.winmm.waveOutGetDevCapsW.handler([0, caps, 84]), 11);
    }
});

test('waveOutMessage answers the driver messages, and the mapper prefers the one device', ()=>{
    // winmm's wave tests send these to a device id and to WAVE_MAPPER.
    const m = machine();
    const DRV_QUERYMAPPABLE = 0x805;
    const DRV_QUERYDEVICEINTERFACE = 0x80c;
    const DRV_QUERYDEVICEINTERFACESIZE = 0x80d;
    const DRVM_MAPPER_PREFERRED_GET = 0x2015;

    assert.equal(m.winmm.waveOutMessage.handler([0, DRV_QUERYMAPPABLE, 0, 0]), 0);
    assert.equal(m.winmm.waveOutMessage.handler([0, DRV_QUERYDEVICEINTERFACESIZE, 0x400, 0]), 0);
    const size = m.get32(0x400);
    assert.equal(m.winmm.waveOutMessage.handler([0, DRV_QUERYDEVICEINTERFACE, 0x500, size]), 0);
    const name = new TextDecoder('utf-16le').decode(m.memory.slice(0x500, 0x500 + size));
    assert.equal(name.indexOf('\0'), size / 2 - 1, 'the size counts the name and its NUL');
    assert.equal(m.winmm.waveOutMessage.handler([0, DRV_QUERYDEVICEINTERFACE, 0x500, 2]), 11,
        'INVALPARAM for a buffer too short');

    m.put32(0x600, 0xdeadbeef);
    assert.equal(m.winmm.waveOutMessage.handler(
        [0xffffffff, DRVM_MAPPER_PREFERRED_GET, 0x600, 0x604]), 0);
    assert.equal(m.get32(0x600), 0, 'the one device');
    assert.equal(m.winmm.waveOutMessage.handler(
        [0xffffffff, DRVM_MAPPER_PREFERRED_GET, 0xffffffff, 0]), 11);
    assert.equal(m.winmm.waveOutMessage.handler([0, 0x7fff, 0, 0]), 8, 'NOTSUPPORTED');
    assert.equal(m.winmm.waveOutMessage.handler([7, DRV_QUERYMAPPABLE, 0, 0]), 2,
        'BADDEVICEID for a device id there is none of');

    m.put32(0x600, 0);
    assert.equal(m.winmm.waveInMessage.handler(
        [0xffffffff, DRVM_MAPPER_PREFERRED_GET, 0x600, 0x604]), 0);
    assert.equal(m.get32(0x600), 0xffffffff, 'no capture device to prefer');
    assert.equal(m.winmm.waveInMessage.handler(
        [0xffffffff, DRVM_MAPPER_PREFERRED_GET, 0, 0x604]), 11);
});

test('a device with no byte rate in its format is refused, not stalled', ()=>{
    // A rate of zero would leave the cursor standing still and queue every
    // buffer for ever, which looks exactly like an audio device that hangs.
    const m = machine();
    for (let at = 0x100; at < 0x120; at++)
    {
        m.memory[at] = 0;
    }
    assert.equal(m.winmm.waveOutOpen.handler([0x200, 0, 0x100, 0, 0, 0]), 32,
        'WAVERR_BADFORMAT: no tag, no rate');
});

test('a driven device retires buffers without the program asking anything', ()=>{
    // The one that matters. A program may wait for a buffer by spinning on
    // WHDR_DONE in its own header -- on Windows another thread sets it -- and
    // while it spins it calls nothing at all. Nothing inside the guest would
    // ever move the cursor, so without a tick from outside the wait is a
    // deadlock by construction.
    const m = machine();
    const device = opened(m);
    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, at, 32]);

    m.tick(150);
    m.pulse();
    assert.equal(m.get32(at + 16) & WHDR_DONE, WHDR_DONE,
        'the flag the program is spinning on was set with no call from it');
    assert.equal(m.done().length, 1, 'and the notification went out too');
});

test('a tick on a device with nothing queued costs nothing', ()=>{
    const m = machine();
    const device = opened(m);
    m.tick(5000);
    m.pulse();
    m.pulse();

    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, at, 32]);
    m.tick(1);
    m.pulse();
    assert.equal(m.get32(at + 16) & WHDR_DONE, 0,
        'five seconds of ticking through silence bought the buffer nothing');
});

test('a turn with no device open, or one with nothing queued, makes nothing', async()=>{
    // Thousands of turns a second pass through it, most with nothing to move.
    const TURNS = 10_000;
    for (const devices of [0, 1])
    {
        const m = machine();
        if (devices > 0)
        {
            opened(m);
            m.pulse();
        }
        const made = await bytesMadeIn('winmm/functions.js', ()=>{
            for (let turn = 0; turn < TURNS; turn++)
            {
                m.pulse();
            }
        }, { windows: 4 });
        assert.ok(made / TURNS < 2, `${made / TURNS} bytes a turn, ${devices} open`);
    }
});

test('a notice told at once makes nothing to wait by', async t=>{
    // As a program that plays has it, some hundred notices a second: run ten thousand at a time
    // `tell` is compiled at once, and V8's last compiler leaves out what it need not make.
    setFlagsFromString('--no-opt');
    setFlagsFromString('--no-maglev');
    t.after(()=>{
        setFlagsFromString('--opt');
        setFlagsFromString('--maglev');
    });
    const TURNS = 2000;
    const m = machine();
    let told = 0;
    m.host.notify = ()=>{
        told++;
    };
    const device = opened(m, CALLBACK_EVENT, 0x88);
    const at = header(m, device, 0x300, BYTES_PER_SECOND / 100);
    let rounds = 0;
    const made = await bytesMadeIn('winmm/functions.js', ()=>{
        for (let turn = 0; turn < TURNS; turn++, rounds++)
        {
            m.winmm.waveOutWrite.handler([device, at, 32]);
            m.tick(11);
            m.pulse();
        }
    }, { named: ['flush', 'tell'] });
    assert.ok(told >= rounds, `${told} buffers told of in ${rounds} rounds`);
    assert.ok(made / TURNS < 16, `${made / TURNS} bytes a notice`);
});

test('a turn of a device that plays and owes nothing makes nothing', async()=>{
    const TURNS = 10_000;
    const { createMixer } = await import('../../audio/output/mixer.js');
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const m = machine();
    m.host.output = ()=>mixer;
    const device = opened(m);
    const at = header(m, device, 0x300, 40_000);
    assert.equal(m.winmm.waveOutWrite.handler([device, at, 32]), 0);
    m.pulse();
    const made = await bytesMadeIn('winmm/functions.js', ()=>{
        for (let turn = 0; turn < TURNS; turn++)
        {
            m.pulse();
        }
    }, { windows: 4 });
    assert.equal(m.report()[0].queued, 1, 'still playing');
    assert.ok(made / TURNS < 24, `${made / TURNS} bytes a turn`);
});

test('the open and close of a device are notices of their own', ()=>{
    const m = machine();
    const device = opened(m);
    assert.deepEqual(m.notices.map((/** @type {any} */ n)=>n.message), [MM_WOM_OPEN]);
    assert.equal(m.notices[0].device, device, 'and it names the handle just handed out');

    assert.equal(m.winmm.waveOutClose.handler([device]), 0);
    assert.deepEqual(m.notices.map((/** @type {any} */ n)=>n.message),
        [MM_WOM_OPEN, MM_WOM_CLOSE]);
});

test('reset returns every queued buffer, in order, with a notice each', ()=>{
    const m = machine();
    const device = opened(m);
    const first = header(m, device, 0x300, BYTES_PER_SECOND);
    const second = header(m, device, 0x340, BYTES_PER_SECOND);
    m.winmm.waveOutWrite.handler([device, first, 32]);
    m.winmm.waveOutWrite.handler([device, second, 32]);

    assert.equal(m.winmm.waveOutReset.handler([device]), 0);
    assert.deepEqual(m.done().map((/** @type {any} */ n)=>n.param), [first, second]);
});

test('a build with no notify behaves exactly as it did', ()=>{
    // The flags are the contract; the notification is on top of it. A host that
    // cannot reach guest code is not a broken one, and a program that polls
    // must not be able to tell the difference.
    const memory = new Uint8Array(0x11000);
    let clock = 1000;
    const winmm = /** @type {any} */ (createWinmmFunctions({
        guest: guestOver(memory),
        now: ()=>clock,
    })).table;

    /** @param {number} at @param {number} value */
    const put32 = (at, value)=>memory.set(new Uint8Array([
        value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff,
    ]), at);
    put32(0x100, 1 | 2 << 16);
    put32(0x104, 44100);
    put32(0x108, BYTES_PER_SECOND);
    put32(0x10c, 4 | 16 << 16);
    assert.equal(winmm.waveOutOpen.handler([0x200, 0, 0x100, 0x9000, 0, CALLBACK_FUNCTION]), 0);

    const device = memory[0x200] | memory[0x201] << 8;
    put32(0x300, 0x800);
    put32(0x304, BYTES_PER_SECOND / 10);
    put32(0x310, 0);
    assert.equal(winmm.waveOutPrepareHeader.handler([device, 0x300, 32]), 0);
    assert.equal(winmm.waveOutWrite.handler([device, 0x300, 32]), 0,
        'a plain number, not a promise');

    clock += 150;
    assert.equal(winmm.waveOutGetID.handler([device, 0x210]), 0);
    assert.equal(memory[0x310] & WHDR_DONE, WHDR_DONE, 'and the flag still arrives');
});

test('a callback that runs guest code parks the entry point that retired the buffer', async()=>{
    // The callback form is the only one that cannot answer at once: running
    // guest code means stopping the thread that called, which a handler can
    // only do by returning a promise.
    const m = machine();
    /** @type {any[]} */
    const calls = [];
    /** @type {(value: number) => void} */
    let answer = ()=>{};
    m.host.notify = (/** @type {any} */ notice)=>{
        calls.push(notice);
        return new Promise(resolve=>{
            answer = resolve;
        });
    };

    const device = opened(m, CALLBACK_FUNCTION, 0x38230b0);
    assert.equal(calls.length, 1, 'the open notice went first');
    answer(0);
    await Promise.resolve();

    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, at, 32]);
    m.tick(150);

    const pending = m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.equal(typeof pending.then, 'function', 'the entry point is waiting');
    assert.equal(m.get32(at + 16) & WHDR_DONE, WHDR_DONE,
        'and the flag was set before the callback was entered, not after');
    answer(0);
    assert.equal(await pending, 0, 'then it answers what it always would have');
});

test('several buffers retiring at once are delivered one at a time, in order', async()=>{
    const m = machine();
    /** @type {number[]} */
    const entered = [];
    /** @type {(() => void)[]} */
    const waiting = [];
    m.host.notify = (/** @type {any} */ notice)=>{
        if (notice.message !== MM_WOM_DONE)
        {
            return;
        }
        entered.push(notice.param);
        return new Promise(resolve=>waiting.push(()=>resolve(0)));
    };

    const device = opened(m, CALLBACK_FUNCTION, 0x9000);
    const first = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    const second = header(m, device, 0x340, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, first, 32]);
    m.winmm.waveOutWrite.handler([device, second, 32]);

    m.tick(500);
    const pending = m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.deepEqual(entered, [first],
        'the second is not entered while the first is still running');

    waiting.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(entered, [first, second], 'and then it is');
    waiting.shift()?.();
    assert.equal(await pending, 0);
});

test('a tick defers the callback form and delivers the rest', async()=>{
    // A tick has no guest thread stopped anywhere, so it cannot run guest code.
    // The flag is still set -- that is what a spinning program needs -- and the
    // callback goes out from the next entry point, which does have a thread.
    const m = machine();
    /** @type {any[]} */
    const calls = [];
    m.host.notify = (/** @type {any} */ notice)=>{
        calls.push(notice);
        return notice.kind === CALLBACK_FUNCTION ? Promise.resolve(0) : undefined;
    };

    const device = opened(m, CALLBACK_FUNCTION, 0x9000);
    await new Promise(resolve=>setTimeout(resolve, 0));
    calls.length = 0;
    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, at, 32]);

    m.tick(150);
    m.pulse();
    assert.equal(m.get32(at + 16) & WHDR_DONE, WHDR_DONE, 'the flag is set anyway');
    assert.equal(calls.length, 0, 'and nothing was called with no thread to call on');

    await m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.deepEqual(calls.map((/** @type {any} */ n)=>n.param), [at],
        'the notice was kept and delivered at the first chance');
});

test('the notifier sends each form somewhere different', async()=>{
    /** @type {any[]} */
    const posted = [];
    /** @type {number[]} */
    const signalled = [];
    /** @type {any[]} */
    const called = [];
    const notify = createWaveNotifier({
        callGuest: (entry, args)=>{
            called.push({ entry, args });
            return Promise.resolve(0);
        },
        post: message=>posted.push(message),
        signal: handle=>signalled.push(handle),
    });

    const notice = {
        instance: 0x1234, device: 0x1000, message: MM_WOM_DONE, param: 0x300,
    };

    notify({ ...notice, kind: CALLBACK_WINDOW, target: 0x77 });
    assert.deepEqual(posted, [{
        hwnd: 0x77, message: MM_WOM_DONE, wParam: 0x1000, lParam: 0x300,
    }], 'the window form carries the device and the header, and no instance');

    notify({ ...notice, kind: CALLBACK_EVENT, target: 0x88 });
    assert.deepEqual(signalled, [0x88], 'the event form says only that something happened');
    assert.equal(posted.length, 1, 'and posts nothing');

    // To the thread the program named, which is often one of its own doing
    // nothing but pump for these -- not whichever thread looks first.
    notify({ ...notice, kind: CALLBACK_THREAD, target: 0x2040 });
    assert.deepEqual(posted[1], {
        hwnd: 0, message: MM_WOM_DONE, wParam: 0x1000, lParam: 0x300, thread: 0x2040,
    });
    posted.pop();

    assert.equal(await notify({ ...notice, kind: CALLBACK_FUNCTION, target: 0x99 }), 0);
    assert.deepEqual(called, [{
        entry: 0x99,
        // waveOutProc(hwo, uMsg, dwInstance, dwParam1, dwParam2)
        args: [0x1000, MM_WOM_DONE, 0x1234, 0x300, 0],
    }]);

    notify({ ...notice, kind: 0, target: 0x99 });
    assert.equal(called.length, 1, 'CALLBACK_NULL is owed nothing');
    assert.equal(posted.length, 1);
    assert.equal(signalled.length, 1);
});

test('the report counts a buffer out and back, and names the cursor driving it', ()=>{
    // A program that stops because a buffer did not come back says nothing
    // about it; from outside the machine only looks slow. `written` against
    // `retired` is what tells a stall from a slow run, and `cursor` is what
    // says which of the two paths ran -- a page with the sound off exercises
    // only one of them, so a defect in the other is invisible without it.
    const m = machine();
    const device = opened(m);

    assert.deepEqual(m.report().map((/** @type {any} */ d)=>
        [d.handle, d.cursor, d.written, d.retired]), [[device, 'clock', 0, 0]]);

    m.winmm.waveOutWrite.handler([device, header(m, device, 0x300, 176400), 32]);
    assert.deepEqual(m.report()[0].written, 1);
    assert.deepEqual(m.report()[0].retired, 0, 'still with the device');
    assert.equal(m.report()[0].queued, 1);
    assert.equal(m.report()[0].bytesWritten, 176400);

    m.tick(1000);
    m.pulse();
    assert.equal(m.report()[0].retired, 1, 'a second of sound, and it is back');
    assert.equal(m.report()[0].bytesRetired, 176400);
    assert.equal(m.report()[0].queued, 0);
});

test('a callback nobody can deliver is reported as owed, not as delivered', ()=>{
    // The buffer came back and the program has not been told. A callback is
    // guest code and needs a thread stopped somewhere known, which a tick has
    // not got, so it waits for the next winmm call the program makes -- and a
    // program that made its last one is never told again. That is a real
    // divergence from Windows, which delivers on a system thread, and this is
    // the only place it is visible.
    const m = machine();
    const device = opened(m, CALLBACK_FUNCTION, 0x9000);
    m.winmm.waveOutWrite.handler([device, header(m, device, 0x300, 176400), 32]);

    m.tick(1000);
    m.pulse();

    const flags = m.get32(0x300 + 16);
    assert.ok((flags & WHDR_DONE) !== 0, 'the flag is set from the tick');
    assert.equal(m.done().length, 0, 'and the program has not been told');
    assert.equal(m.report()[0].owed, 1);
    assert.equal(m.report()[0].deferred, true, 'because only a thread can run it');

    // The next call the program makes is the first moment there is one.
    m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.equal(m.done().length, 1);
    assert.equal(m.report()[0].owed, 0);
    assert.equal(m.report()[0].deferred, false);
});

test('waveOut expands mu-law across the last byte in a mixer slot', async()=>{
    const { createMixer } = await import('../../audio/output/mixer.js');
    const { tableViews } = await import('../../audio/output/mix.js');
    const mixer = createMixer({ made: soundMemory() });
    const track = mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    const { pcm, ring } = tableViews(mixer.table).slots[track.slot];
    const end = pcm.length - 1;
    track.write(new Uint8Array(end));
    ring.consume(end);
    const m = machine();
    m.host.output = ()=>({ open: ()=>track });
    m.put32(0x100, 7 | 1 << 16);
    m.put32(0x104, 48000);
    m.put32(0x108, 48000);
    m.put32(0x10c, 1 | 8 << 16);
    assert.equal(m.winmm.waveOutOpen.handler([0x200, -1, 0x100, 0, 0, 0]), 0);
    const device = m.get32(0x200);
    m.memory.set([0x80, 0], 0x800);
    m.put32(0x300, 0x800);
    m.put32(0x304, 2);
    assert.equal(m.winmm.waveOutPrepareHeader.handler([device, 0x300, 32]), 0);
    assert.equal(m.winmm.waveOutWrite.handler([device, 0x300, 32]), 0);
    assert.equal(ring.available(), 4);
    assert.deepEqual([pcm[end], pcm[0], pcm[1], pcm[2]], [0x7c, 0x7d, 0x84, 0x82]);
});

test('a device with a real mixer retires even a very small buffer', async()=>{
    // Miles opens a wave device and writes one tiny buffer as a probe, then
    // waits for WOM_DONE before it will write anything else. A device that
    // never retires that buffer leaves the program spinning for ever with
    // nothing drawn -- which from outside is a black window, not a silent one.
    const { createMixer } = await import('../../audio/output/mixer.js');
    const memory = new Uint8Array(0x10000);
    let clock = 0;

    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const wave = /** @type {any} */ (createWinmmFunctions({
        guest: guestOver(memory),
        now: ()=>clock,
        output: ()=>mixer,
    }));
    const winmm = wave.table;

    /** @param {number} at @param {number} value */
    const put32 = (at, value)=>memory.set(new Uint8Array([
        value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff,
    ]), at);
    // WAVEFORMATEX: PCM, stereo, 44100 Hz, 16 bits -- what a program of this
    // era opens with, and 32 bytes of it is eight frames.
    put32(0x100, 1 | 2 << 16);
    put32(0x104, 44100);
    put32(0x108, 44100 * 4);
    put32(0x10c, 4 | 16 << 16);
    assert.equal(winmm.waveOutOpen.handler([0x200, 0, 0x100, 0, 0, 0]), 0);
    const device = memory[0x200] | memory[0x201] << 8;

    put32(0x300, 0x800);
    put32(0x304, 32);
    assert.equal(winmm.waveOutPrepareHeader.handler([device, 0x300, 32]), 0);
    assert.equal(winmm.waveOutWrite.handler([device, 0x300, 32]), 0);

    // The device plays it as a running worklet would, and the driver's own
    // tick moves the cursor between guest calls.
    const speaker = await deviceOf(mixer);
    for (let turn = 0; turn < 16; turn++)
    {
        mixer.pump();
        speaker.read(256);
        clock += 50;
        wave.tick();
    }

    const flags = memory[0x300 + 16] | memory[0x300 + 17] << 8;
    assert.ok((flags & 0x00000001) !== 0, `the buffer came back (flags 0x${flags.toString(16)})`);
    // And the report says which of the two cursors did it, which is the only
    // way to tell this path from the one a page with the sound off takes.
    assert.equal(wave.diagnostics()[0].cursor, 'device');
    assert.equal(wave.diagnostics()[0].retired, 1);
});

test('a block and a sound longer than the mixer\'s ring are heard whole', async()=>{
    // A program that plays a whole file from one buffer: 200000 bytes, where a
    // track holds 65536 at a time.
    const { createMixer } = await import('../../audio/output/mixer.js');
    const memory = new Uint8Array(0x100000);
    let clock = 0;
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    let next = 0x80000;
    const guest = guestOver(memory);
    const wave = /** @type {any} */ (createWinmmFunctions({ guest, now: ()=>clock,
        output: ()=>mixer,
        allocate: bytes=>(next += bytes + 16) - bytes - 16, free: ()=>{} }));
    const winmm = wave.table;
    const length = 200000;
    const speaker = await deviceOf(mixer);
    /** Frames heard that are not silence, until `done` or three times the sound's length. */
    const heard = (/** @type {() => boolean} */ done)=>{
        let count = 0;
        for (let turn = 0; turn < 3 * length / 2048 && !done(); turn++)
        {
            mixer.pump();
            count += speaker.read(2048).filter((/** @type {number} */ s, /** @type {number} */ i)=>
                i % 2 === 0 && s !== 0).length;
            clock += 2048 / 48;
            wave.tick();
        }
        return count;
    };
    // WAVEFORMATEX: PCM, mono, 48000 Hz, 8 bits.
    guest.set32s(0x100, [1 | 1 << 16, 48000, 48000, 1 | 8 << 16]);
    assert.equal(winmm.waveOutOpen.handler([0x200, 0, 0x100, 0, 0, 0]), 0);
    const device = guest.ptr(0x200);
    guest.set32s(0x300, [0x1000, length]);
    memory.fill(0xc0, 0x1000, 0x1000 + length);
    winmm.waveOutPrepareHeader.handler([device, 0x300, 32]);
    assert.equal(winmm.waveOutWrite.handler([device, 0x300, 32]), 0);
    const played = heard(()=>(guest.u32(0x310) & WHDR_DONE) !== 0);
    assert.equal(guest.u32(0x310) & WHDR_DONE, WHDR_DONE, 'the block comes back');
    assert.ok(played >= length - 48 * 100, `${played} frames of ${length} heard`);
    winmm.waveOutReset.handler([device]);

    const riff = [0x46464952, 36 + length, 0x45564157, 0x20746d66, 16, 1 | 1 << 16, 48000,
        48000, 1 | 8 << 16, 0x61746164, length];
    guest.set32s(0x1000 - 44, riff);
    assert.equal(winmm.PlaySoundA.handler([0x1000 - 44, 0, 4 | 1]), 1);
    const sound = heard(()=>false);
    assert.ok(sound >= length && sound < length + 4096, `${sound} frames of ${length} heard`);
    assert.equal(winmm.PlaySoundA.handler([0x1000 - 44, 0, 4 | 1 | 8]), 1);
    assert.ok(heard(()=>false) > 2 * length, 'a looped one goes round without a gap');
    winmm.PlaySoundA.handler([0, 0, 0]);
});

test('every notice of a burst is delivered on the thread whose call it answers', async()=>{
    // Delivering one means running guest code: the caller parks on a promise
    // while it does, and the loop gives every other thread its turns. By the
    // time the next notice goes out the thread on the processor is somebody
    // else -- and a callback frame built on a stranger's stack is a crash with
    // no author, which is exactly how one arrived.
    const m = machine();
    /** @type {{ message: number, thread: string | undefined }[]} */
    const delivered = [];
    /** @type {((value: number) => void)[]} */
    const waiting = [];
    let current = { name: 'main' };
    m.host.currentThread = ()=>current;
    /** @param {any} notice @param {any} thread */
    m.host.notify = (notice, thread)=>{
        delivered.push({ message: notice.message, thread: thread?.name });
        return new Promise(resolve=>waiting.push(resolve));
    };

    const device = opened(m, CALLBACK_FUNCTION, 0x38230b0);
    assert.deepEqual(delivered.map(one=>one.thread), ['main'],
        'the open notice went out on the thread that opened');

    // The loop handed the processor to somebody else while that was running.
    current = { name: 'thread-7' };
    waiting.shift()?.(0);
    await Promise.resolve();
    await Promise.resolve();

    assert.ok(delivered.every(one=>one.thread === 'main'),
        'and every notice after it still belongs to the thread whose call it answers');
    assert.ok(device > 0);
});

test('a callback-form WOM_DONE goes to the notice thread, never to the caller', ()=>{
    // The device's driver delivers WOM_DONE from a thread of its own. A program
    // is written against that: its write path and its callback take one lock,
    // which is a recursion on the caller's stack and a handoff on two threads.
    const m = machine();
    /** @type {any[]} */
    const threaded = [];
    m.host.deliverDone = (/** @type {any} */ notice)=>threaded.push(notice);

    const device = opened(m, CALLBACK_FUNCTION, 0x38230b0);
    assert.equal(m.notices.length, 1, 'the open notice still goes out on the caller');
    assert.equal(m.notices[0].message, MM_WOM_OPEN);

    const at = header(m, device, 0x300, BYTES_PER_SECOND / 10);
    m.winmm.waveOutWrite.handler([device, at, 32]);
    m.tick(150);
    m.pulse();

    assert.equal(m.get32(at + 16) & WHDR_DONE, WHDR_DONE, 'the flag is set first');
    assert.deepEqual(threaded.map((/** @type {any} */ n)=>[n.message, n.param, n.target]),
        [[MM_WOM_DONE, at, 0x38230b0]], 'and the done notice went to the thread, from the tick');
    assert.equal(m.notices.length, 1, 'not to the caller');
    assert.equal(m.report()[0].owed, 0, 'nothing is held back');
    assert.equal(m.report()[0].deferred, false);

    const answer = m.winmm.waveOutGetID.handler([device, 0x210]);
    assert.equal(answer, 0, 'and no entry point is parked for it');
});

test('PlaySound plays a WAVE image from memory, loops it, and null stops it', async()=>{
    const { createMixer } = await import('../../audio/output/mixer.js');
    const memory = new Uint8Array(0x10000);
    /** @type {string[]} */
    const diverged = [];
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    /** The heap blocks handed out and not given back, by address: their sizes. */
    const live = new Map();
    let next = 0x8000;
    const wave = /** @type {any} */ (createWinmmFunctions({
        guest: guestOver(memory),
        now: ()=>0,
        output: ()=>mixer,
        allocate: bytes=>{
            const at = next;
            next += (bytes + 15) & ~15;
            live.set(at, bytes);
            return at;
        },
        free: at=>void live.delete(at),
        /** @param {string} api @param {string} detail */
        divergence: (api, detail)=>diverged.push(`${api}: ${detail}`),
    }));
    const winmm = wave.table;

    // A RIFF WAVE of eight stereo 16-bit frames at 44.1 kHz, with an odd-sized
    // chunk before the data so the pad byte is stepped over.
    const text = (/** @type {string} */ s)=>[...s].map(c=>c.charCodeAt(0));
    const le32 = (/** @type {number} */ v)=>[v & 0xff, v >>> 8 & 0xff, v >>> 16 & 0xff,
        v >>> 24 & 0xff];
    const fmt = [1, 0, 2, 0, ...le32(44100), ...le32(44100 * 4), 4, 0, 16, 0];
    const body = [...text('WAVE'), ...text('fmt '), ...le32(16), ...fmt,
        ...text('LIST'), ...le32(3), 1, 2, 3, 0,
        ...text('data'), ...le32(32), ...new Array(32).fill(0x40)];
    memory.set([...text('RIFF'), ...le32(body.length), ...body], 0x800);

    assert.equal(winmm.PlaySoundA.handler([0x800, 0, 0x0001 | 0x0004 | 0x0008]), 1);
    assert.equal(mixer.diagnostics().tracks, 1);
    // The samples kept while they play are a block of the heap, not a host copy.
    const kept = [...live].find(([, size])=>size === 32);
    assert.ok(kept, 'the samples in a block of the heap');
    assert.ok(memory.subarray(kept[0], kept[0] + 32).every(byte=>byte === 0x40));
    const speaker = await deviceOf(mixer);
    for (let turn = 0; turn < 8; turn++)
    {
        mixer.pump();
        speaker.read(64);
        wave.tick();
    }
    assert.ok(mixer.diagnostics().produced > 8 * 48000 / 44100 + 1,
        'a looped sound is heard past its own end');

    assert.equal(winmm.PlaySoundA.handler([0, 0, 0]), 1);
    assert.equal(mixer.diagnostics().tracks, 0, 'null stops what is playing');
    assert.equal(live.has(kept[0]), false, 'and gives its samples back');

    assert.deepEqual(diverged, []);
    assert.equal(argBytesOf(winmm.PlaySoundA), 12);
    assert.equal(argBytesOf(winmm.sndPlaySoundA), 8);

    // The wide forms and an image in memory, which has no name to read.
    assert.equal(winmm.PlaySoundW.handler([0x800, 0, 0x0001 | 0x0004]), 1);
    assert.equal(mixer.diagnostics().tracks, 1);
    assert.equal(winmm.sndPlaySoundW.handler([0, 0]), 1);
    assert.equal(mixer.diagnostics().tracks, 0);
    assert.deepEqual([argBytesOf(winmm.PlaySoundW), argBytesOf(winmm.sndPlaySoundW)], [12, 8]);

    // PlaySound is PlaySoundA under the name it had first.
    assert.equal(winmm.PlaySound.handler([0x800, 0, 0x0001 | 0x0004]), 1);
    assert.equal(mixer.diagnostics().tracks, 1);
    assert.equal(winmm.PlaySound.handler([0, 0, 0]), 1);
    assert.equal(mixer.diagnostics().tracks, 0);
    assert.equal(argBytesOf(winmm.PlaySound), 12);
});

test('PlaySound plays a file by name, a bare one as its .wav, and a WAVE resource', async()=>{
    // Wine's wave.c test_PlaySound.
    const memory = new Uint8Array(0x40000);
    const guest = guestOver(memory);
    let clock = 0;
    let next = 0x20000;
    /** @type {Set<number>} */
    const live = new Set();
    const allocate = (/** @type {number} */ bytes)=>{
        const at = next;
        next += (bytes + 15) & ~15;
        live.add(at);
        return at;
    };
    // Half a second of PCM, mono, 8 kHz, 8 bits.
    const image = new Uint8Array(new Uint32Array([0x46464952, 36 + 4000, 0x45564157, 0x20746d66,
        16, 1 | 1 << 16, 8000, 8000, 1 | 8 << 16, 0x61746164, 4000,
        ...new Array(1000).fill(0x90909090)]).buffer);
    memory.set(image, 0x1000);
    /** @type {any[]} */
    const asked = [];
    /** @type {string[]} */
    const diverged = [];
    const wave = /** @type {any} */ (createWinmmFunctions({ guest, now: ()=>clock, allocate,
        free: at=>void live.delete(at),
        readFile: async name=>{
            asked.push(name);
            if (!name.endsWith('mysound.wav'))
            {
                return null;
            }
            const at = allocate(image.length);
            memory.set(image, at);
            return { at, size: image.length };
        },
        resource: (module, name, type)=>{
            asked.push([module, name, type]);
            return name === 'TEST_WAV' ? { at: 0x1000, size: image.length } : null;
        },
        divergence: (api, detail)=>diverged.push(`${api}: ${detail}`) }));
    const winmm = wave.table;
    const [ASYNC, NODEFAULT, NOSTOP, FILENAME, ALIAS, RESOURCE] =
        [1, 2, 0x10, 0x20000, 0x10000, 0x40004];
    // A name is a pointer above 0xFFFF; below it is an integer resource id.
    const play = (/** @type {string} */ name, /** @type {number} */ flags, module = 0, wide = false)=>{
        guest.setText(0x10100, name, wide, 260);
        return winmm[wide ? 'PlaySoundW' : 'PlaySoundA'].handler([0x10100, module, flags]);
    };
    assert.equal(await play('C:\\T\\mysound.wav', FILENAME | ASYNC), 1);
    assert.equal(live.size, 1, 'the file\'s own block is the sound kept');
    assert.equal(await play('mysound', FILENAME | ASYNC, 0, true), 1, 'a bare name is its .wav');
    assert.deepEqual(asked.slice(-2), ['mysound', 'mysound.wav']);
    assert.equal(live.size, 1, 'the one before is given back');
    assert.equal(await play('C:\\T.d\\mysound.', FILENAME | ASYNC), 0,
        'a name ending in a dot is given no extension');
    assert.equal(asked.at(-1), 'C:\\T.d\\mysound.');
    const noDefault = 'PlaySound: the default sound is not played for one not found';
    assert.deepEqual(diverged.splice(0), [noDefault]);
    assert.equal(await play('C:\\T\\none.wav', FILENAME | ASYNC | NODEFAULT), 0);
    assert.deepEqual(diverged, [], 'SND_NODEFAULT asks for silence');
    assert.equal(await play('mysound.wav', ALIAS | ASYNC | NODEFAULT), 1,
        'an alias that names no system sound is a file');
    assert.equal(diverged.length, 1, 'and the look-up skipped is said');

    assert.equal(play('TEST_WAV', RESOURCE | ASYNC | NOSTOP), 0, 'one plays, and is not stopped');
    clock += 500;
    wave.tick();
    assert.equal(live.size, 0, 'a sound that ended is given back');
    assert.equal(play('TEST_WAV', RESOURCE | ASYNC | NOSTOP, 0x400000), 1);
    assert.deepEqual(asked.at(-1), [0x400000, 'TEST_WAV', 'WAVE']);
    assert.equal(winmm.PlaySoundA.handler([7, 0, RESOURCE | ASYNC]), 0, 'an id nothing has');
    assert.equal(diverged.at(-1), noDefault);
    const said = diverged.length;
    assert.equal(winmm.PlaySoundA.handler([7, 0, RESOURCE | ASYNC | NODEFAULT]), 0);
    assert.equal(diverged.length, said);
    assert.deepEqual(asked.at(-1), [0, 7, 'WAVE']);

    // Without SND_ASYNC the call lasts the sound, or until another call stops it.
    /** @type {number[]} */
    const answers = [];
    const waited = play('TEST_WAV', RESOURCE);
    waited.then((/** @type {number} */ answer)=>answers.push(answer));
    clock += 499;
    wave.tick();
    await Promise.resolve();
    assert.deepEqual(answers, []);
    clock += 1;
    wave.tick();
    assert.equal(await waited, 1);
    const stopped = play('TEST_WAV', RESOURCE);
    assert.equal(winmm.PlaySoundA.handler([0, 0, 0]), 1);
    assert.equal(await stopped, 1);
    assert.equal(live.size, 0);
});

test('the timer reports the periods timeSetEvent accepts', ()=>{
    // timer.c test_timeGetDevCaps.
    const m = machine();
    assert.equal(m.winmm.timeGetDevCaps.handler([0x400, 0]), TIMERR_NOCANDO);
    assert.equal(m.winmm.timeGetDevCaps.handler([0, 8]), TIMERR_NOCANDO);
    assert.equal(m.winmm.timeGetDevCaps.handler([0, 0]), TIMERR_NOCANDO);
    assert.equal(m.winmm.timeGetDevCaps.handler([0x400, 8]), 0);
    assert.deepEqual([m.get32(0x400), m.get32(0x404)], [1, 1000000],
        'wPeriodMin and wPeriodMax, the delays timeSetEvent takes');
    assert.equal(argBytesOf(m.winmm.timeGetDevCaps), 8);
});

test('the wave-out volume is one level for the device, heard through every track', ()=>{
    const memory = new Uint8Array(0x11000);
    /** @type {{ gain: number }[]} */
    const tracks = [];
    const wave = /** @type {any} */ (createWinmmFunctions({
        guest: guestOver(memory),
        now: ()=>0,
        output: ()=>({
            open(){
                const track = {
                    gain: 1, playedBytes: ()=>0, write: ()=>0, close(){}, reset(){},
                };
                tracks.push(track);
                return track;
            },
        }),
    }));
    const winmm = wave.table;
    const view = new DataView(memory.buffer);
    view.setUint32(0x100, 1 | 2 << 16, true);
    view.setUint32(0x104, 22050, true);
    view.setUint32(0x108, 22050 * 4, true);
    view.setUint32(0x10c, 4 | 16 << 16, true);
    assert.equal(winmm.waveOutOpen.handler([0x200, 0, 0x100, 0, 0, 0]), 0);
    const device = view.getUint32(0x200, true);

    assert.equal(winmm.waveOutGetVolume.handler([device, 0]), 11, 'MMSYSERR_INVALPARAM');
    assert.equal(winmm.waveOutGetVolume.handler([device, 0x300]), 0);
    assert.equal(view.getUint32(0x300, true), 0xffffffff, 'full volume to start with');

    // One level: the low word, which is what a device without separate left
    // and right control takes, and what it says it has.
    assert.equal(winmm.waveOutSetVolume.handler([device, 0x2000_8000]), 0);
    assert.equal(tracks[0].gain, 0x8000 / 0xffff);
    assert.equal(winmm.waveOutGetVolume.handler([0, 0x300]), 0, 'the device by its id');
    assert.equal(view.getUint32(0x300, true), 0x8000_8000);
    assert.equal(winmm.waveOutGetDevCapsA.handler([0, 0x10400, 52]), 0);
    assert.equal(view.getUint32(0x10400 + 48, true) & 0x0008, 0, 'no WAVECAPS_LRVOLUME');
    assert.equal(view.getUint32(0x10400 + 48, true), 0x0004 | 0x0020,
        'but WAVECAPS_VOLUME, and WAVECAPS_SAMPLEACCURATE -- not PITCH or PLAYBACKRATE');

    // A device opened later plays at the level already set.
    assert.equal(winmm.waveOutSetVolume.handler([0xffffffff, 0x4000]), 0, 'WAVE_MAPPER');
    assert.equal(winmm.waveOutOpen.handler([0x204, 0, 0x100, 0, 0, 0]), 0);
    assert.deepEqual(tracks.map(track=>track.gain), [0x4000 / 0xffff, 0x4000 / 0xffff]);

    assert.equal(winmm.waveOutSetVolume.handler([1, 0]), 2, 'MMSYSERR_BADDEVICEID');
    assert.equal(winmm.waveOutSetVolume.handler([0x7fff0000, 0]), 5, 'MMSYSERR_INVALHANDLE');
    assert.deepEqual([argBytesOf(winmm.waveOutGetVolume), argBytesOf(winmm.waveOutSetVolume)], [8,
        8]);
});

test('an error code reads as text, cut to the buffer, and an unknown one is refused', ()=>{
    const m = machine();
    const MMSYSERR_BADERRNUM = 9;
    assert.equal(m.winmm.waveOutGetErrorTextA.handler([2, 0x400, 256]), 0);
    const text = String.fromCharCode(...m.memory.slice(0x400, m.memory.indexOf(0, 0x400)));
    assert.ok(text.length > 10, `MMSYSERR_BADDEVICEID reads as "${text}"`);
    assert.equal(m.winmm.waveOutGetErrorTextA.handler([34, 0x500, 256]), 0, 'WAVERR_UNPREPARED');
    assert.notEqual(m.memory[0x500], 0);

    m.memory.fill(0xaa, 0x600, 0x610);
    assert.equal(m.winmm.waveOutGetErrorTextA.handler([2, 0x600, 5]), 0);
    assert.deepEqual([...m.memory.slice(0x600, 0x606)],
        [...text.slice(0, 4)].map(c=>c.charCodeAt(0)).concat([0, 0xaa]),
        'four characters and the terminator');
    assert.equal(m.winmm.waveOutGetErrorTextA.handler([2, 0x600, 0]), 0, 'no room, no text');
    assert.equal(m.winmm.waveOutGetErrorTextA.handler([200, 0x600, 256]), MMSYSERR_BADERRNUM);

    assert.equal(m.winmm.waveOutGetErrorTextW.handler([2, 0x700, 256]), 0);
    const wide = [];
    for (let at = 0x700; m.memory[at] | m.memory[at + 1]; at += 2)
    {
        wide.push(m.memory[at] | m.memory[at + 1] << 8);
    }
    assert.equal(String.fromCharCode(...wide), text, 'the same text in UTF-16');
    assert.deepEqual([argBytesOf(m.winmm.waveOutGetErrorTextA),
        argBytesOf(m.winmm.waveOutGetErrorTextW)],
    [12, 12]);
});

test('wave-in reads wave-out\'s error text, and MIDI in and out read the MIDI codes', ()=>{
    // winmm.spec: waveInGetErrorTextA/W are waveOutGetErrorTextA/W, and
    // midiInGetErrorTextA/W are midiOutGetErrorTextA/W.
    const m = machine();
    const MMSYSERR_BADERRNUM = 9;
    const WAVERR_UNPREPARED = 34;
    const MIDIERR_UNPREPARED = 64;
    const MIDIERR_DONT_CONTINUE = 71;
    /** @param {number} at */
    const ansi = at=>String.fromCharCode(...m.memory.slice(at, m.memory.indexOf(0, at)));
    /** @param {number} at */
    const wide = at=>{
        const units = [];
        for (let unit = at; m.memory[unit] | m.memory[unit + 1]; unit += 2)
        {
            units.push(m.memory[unit] | m.memory[unit + 1] << 8);
        }
        return String.fromCharCode(...units);
    };
    /** @param {string} name @param {number} code @param {number} at */
    const text = (name, code, at)=>{
        m.memory.fill(0, at, at + 0x100);
        assert.equal(m.winmm[name].handler([code, at, 0x40]), 0, `${name}(${code})`);
        return name.endsWith('W') ? wide(at) : ansi(at);
    };

    const unprepared = text('waveOutGetErrorTextA', WAVERR_UNPREPARED, 0x400);
    assert.equal(text('waveInGetErrorTextA', WAVERR_UNPREPARED, 0x500), unprepared);
    assert.equal(text('waveInGetErrorTextW', WAVERR_UNPREPARED, 0x600), unprepared);

    const midi = text('midiOutGetErrorTextA', MIDIERR_UNPREPARED, 0x400);
    assert.ok(midi.length > 10 && midi !== unprepared, `MIDIERR_UNPREPARED reads as "${midi}"`);
    assert.equal(text('midiOutGetErrorTextW', MIDIERR_UNPREPARED, 0x500), midi);
    assert.equal(text('midiInGetErrorTextA', MIDIERR_UNPREPARED, 0x600), midi);
    assert.equal(text('midiInGetErrorTextW', MIDIERR_UNPREPARED, 0x700), midi);
    assert.ok(text('midiInGetErrorTextA', MIDIERR_DONT_CONTINUE, 0x400).length > 10);
    assert.equal(text('midiOutGetErrorTextA', 2, 0x400), text('waveInGetErrorTextA', 2, 0x500),
        'the shared codes read the same whichever family is asked');

    assert.equal(m.winmm.midiOutGetErrorTextA.handler([WAVERR_UNPREPARED, 0x400, 0x40]),
        MMSYSERR_BADERRNUM, 'a wave code is not a MIDI one');
    assert.equal(m.winmm.waveInGetErrorTextA.handler([MIDIERR_UNPREPARED, 0x400, 0x40]),
        MMSYSERR_BADERRNUM, 'nor a MIDI code a wave one');
    assert.deepEqual(['waveInGetErrorTextA', 'waveInGetErrorTextW', 'midiInGetErrorTextA',
        'midiInGetErrorTextW', 'midiOutGetErrorTextA', 'midiOutGetErrorTextW']
        .map(name=>argBytesOf(m.winmm[name])), [12, 12, 12, 12, 12, 12]);
});

test('the wide MCI string calls answer as the ANSI ones do, in UTF-16', ()=>{
    const m = machine();
    const MCIERR_CANNOT_LOAD_DRIVER = 266;
    const MCI_ALL_DEVICE_ID = 0xffffffff;
    /** @param {string} text @param {number} at */
    const putWide = (text, at)=>{
        [...text].forEach((c, index)=>m.memory.set([c.charCodeAt(0) & 0xff,
            c.charCodeAt(0) >>> 8], at + index * 2));
        m.memory.set([0, 0], at + text.length * 2);
        return at;
    };

    m.memory.fill(0x55, 0x600, 0x640);
    assert.equal(m.winmm.mciSendStringW.handler([putWide('sysinfo all quantity', 0x400),
        0x600, 0x20, 0]), 0);
    assert.deepEqual([...m.memory.slice(0x600, 0x605)], [0x30, 0, 0, 0, 0x55],
        '"0" and a wide terminator');
    assert.equal(m.winmm.mciSendStringW.handler([putWide('open cdaudio alias cd', 0x400),
        0x600, 0x20, 0]), MCIERR_CANNOT_LOAD_DRIVER);
    assert.deepEqual([...m.memory.slice(0x600, 0x602)], [0, 0], 'emptied on an error');

    assert.equal(m.winmm.mciGetDeviceIDW.handler([putWide('cdaudio', 0x400)]), 0,
        'no device of that name is open');
    // mci.c: mciGetDeviceIDA("all") is MCI_ALL_DEVICE_ID.
    assert.equal(m.winmm.mciGetDeviceIDW.handler([putWide('all', 0x400)]), MCI_ALL_DEVICE_ID);
    m.memory.set([...'all'].map(c=>c.charCodeAt(0)).concat([0]), 0x480);
    assert.equal(m.winmm.mciGetDeviceIDA.handler([0x480]), MCI_ALL_DEVICE_ID);
    assert.deepEqual([argBytesOf(m.winmm.mciSendStringW), argBytesOf(m.winmm.mciGetDeviceIDW)],
        [16, 4]);
});

test('an MCI string ending just short of the end of its memory is read without reading past it',
    ()=>{
        // Past the end lies another allocation, or nothing: memory refuses a read
        // that runs into it, as the memory layer refuses one past a region's end.
        // The machine's guest is one region to the buffer's end: a read past
        // it faults.
        const m = machine();
        const end = m.memory.length;
        const command = 'sysinfo all quantity';
        const wide = end - 8 - (command.length + 1) * 2;
        [...command, '\0'].forEach((c, index)=>
            m.memory.set([c.charCodeAt(0), 0], wide + index * 2));
        assert.equal(m.winmm.mciSendStringW.handler([wide, 0x600, 0x20, 0]), 0);
        assert.deepEqual([...m.memory.slice(0x600, 0x604)], [0x30, 0, 0, 0]);
        m.memory.set([...'all'].map(c=>c.charCodeAt(0)).concat([0]), end - 8 - 4);
        assert.equal(m.winmm.mciGetDeviceIDA.handler([end - 8 - 4]), 0xffffffff);
    });

test('MCI answers a command string as a machine with no MCI device does', ()=>{
    // mci.c test_mciParser for the parse errors; mcicda.c for what opening the
    // CD player gives where it cannot load; a build that reads no file has no driver.
    const m = machine();
    const MCIERR_UNRECOGNIZED_COMMAND = 261;
    const MCIERR_INVALID_DEVICE_NAME = 263;
    const MCIERR_CANNOT_LOAD_DRIVER = 266;
    const MCIERR_MISSING_COMMAND_STRING = 267;
    const MCIERR_CANNOT_USE_ALL = 279;
    const MCIERR_EXTENSION_NOT_FOUND = 281;
    const MCIERR_MISSING_DEVICE_NAME = 292;
    /** @param {string} command */
    const send = command=>{
        m.memory.set([...command].map(c=>c.charCodeAt(0)).concat([0]), 0x400);
        m.memory.fill(0x55, 0x600, 0x640);
        return m.winmm.mciSendStringA.handler([0x400, 0x600, 0x40, 0]);
    };
    /** The answer the return buffer holds. */
    const returned = ()=>String.fromCharCode(...m.memory.slice(0x600, m.memory.indexOf(0, 0x600)));

    assert.equal(send(''), MCIERR_MISSING_COMMAND_STRING);
    assert.equal(send('open'), MCIERR_MISSING_DEVICE_NAME);
    assert.equal(send('open cdaudio alias c notify shareable'), MCIERR_CANNOT_LOAD_DRIVER);
    assert.equal(returned(), '', 'the return buffer is emptied on an error');
    assert.equal(send('OPEN new type waveaudio alias mysound'), MCIERR_CANNOT_LOAD_DRIVER);
    assert.equal(send('open "C:\\Music\\track one.mid" alias music'), MCIERR_CANNOT_LOAD_DRIVER,
        'a sequence, by its extension');
    assert.equal(send('open C:\\data\\thing.xyz'), MCIERR_EXTENSION_NOT_FOUND);
    assert.equal(send('open nosuchdevice'), MCIERR_INVALID_DEVICE_NAME);
    assert.equal(send('play cdaudio from 1 to 2'), MCIERR_CANNOT_LOAD_DRIVER,
        'a command to a device by its type opens it first');
    assert.equal(send('play c'), MCIERR_INVALID_DEVICE_NAME, 'an alias nothing opened');
    assert.equal(send('status all time format'), MCIERR_CANNOT_USE_ALL);
    assert.equal(send('frobnicate c'), MCIERR_UNRECOGNIZED_COMMAND);
    assert.equal(send('close all'), 0, 'nothing open is nothing to close');
    assert.equal(send('sysinfo all quantity'), 0);
    assert.equal(returned(), '0');
    assert.equal(send('sysinfo cdaudio quantity open'), 0);
    assert.equal(returned(), '0');

    m.memory.set([...'cdaudio'].map(c=>c.charCodeAt(0)).concat([0]), 0x400);
    assert.equal(m.winmm.mciGetDeviceIDA.handler([0x400]), 0, 'no device of that name is open');
    assert.deepEqual([argBytesOf(m.winmm.mciSendStringA), argBytesOf(m.winmm.mciGetDeviceIDA)],
        [16, 4]);

    // The command form's open agrees with the string form.
    const MCI_OPEN = 0x0803;
    const MCI_OPEN_TYPE = 0x2000;
    m.memory.set([...'cdaudio'].map(c=>c.charCodeAt(0)).concat([0]), 0x480);
    m.put32(0x500 + 8, 0x480);
    assert.equal(m.winmm.mciSendCommandA.handler([0, MCI_OPEN, MCI_OPEN_TYPE, 0x500]),
        MCIERR_CANNOT_LOAD_DRIVER);
});

test('the wide MCI command, the element-id lookups and the error strings', ()=>{
    const m = machine();
    const MCI_OPEN = 0x0803;
    const MCI_PLAY = 0x0806;
    const MCI_OPEN_ELEMENT = 0x0200;
    const MCI_OPEN_TYPE_ID = 0x1000;
    const MCI_OPEN_TYPE = 0x2000;
    const MCIERR_INVALID_DEVICE_ID = 257;
    const MCIERR_CANNOT_LOAD_DRIVER = 266;
    const MCIERR_EXTENSION_NOT_FOUND = 281;
    const MCIERR_NULL_PARAMETER_BLOCK = 297;
    const MCIERR_CUSTOM_DRIVER_BASE = 512;
    /** @param {string} text @param {number} at */
    const putWide = (text, at)=>{
        [...text, '\0'].forEach((c, index)=>m.memory.set([c.charCodeAt(0) & 0xff,
            c.charCodeAt(0) >>> 8], at + index * 2));
        return at;
    };
    /** @param {number} at */
    const wideAt = at=>{
        const units = [];
        for (let unit = at; m.memory[unit] | m.memory[unit + 1]; unit += 2)
        {
            units.push(m.memory[unit] | m.memory[unit + 1] << 8);
        }
        return String.fromCharCode(...units);
    };

    // MCI_OPEN_PARMSW: the type at 8, the element at 12, both UTF-16.
    const parms = 0x500;
    m.put32(parms + 8, putWide('cdaudio', 0x400));
    assert.equal(m.winmm.mciSendCommandW.handler([0, MCI_OPEN, MCI_OPEN_TYPE, parms]),
        MCIERR_CANNOT_LOAD_DRIVER, 'as the ANSI command answers for the same type');
    m.put32(parms + 12, putWide('C:\\music\\song.mid', 0x600));
    assert.equal(m.winmm.mciSendCommandW.handler([0, MCI_OPEN, MCI_OPEN_ELEMENT, parms]),
        MCIERR_CANNOT_LOAD_DRIVER);
    m.put32(parms + 12, putWide('C:\\thing.xyz', 0x600));
    assert.equal(m.winmm.mciSendCommandW.handler([0, MCI_OPEN, MCI_OPEN_ELEMENT, parms]),
        MCIERR_EXTENSION_NOT_FOUND);
    m.put32(parms + 8, 0x204);
    assert.equal(m.winmm.mciSendCommandW.handler(
        [0, MCI_OPEN, MCI_OPEN_TYPE | MCI_OPEN_TYPE_ID, parms]), MCIERR_CANNOT_LOAD_DRIVER);
    assert.equal(m.winmm.mciSendCommandW.handler([0, MCI_OPEN, MCI_OPEN_TYPE, 0]),
        MCIERR_NULL_PARAMETER_BLOCK);
    assert.equal(m.winmm.mciSendCommandW.handler([1, MCI_PLAY, 0, parms]),
        MCIERR_INVALID_DEVICE_ID, 'no device is open to play');

    m.memory.set([...'cdaudio'].map(c=>c.charCodeAt(0)).concat([0]), 0x480);
    assert.equal(m.winmm.mciGetDeviceIDFromElementIDA.handler([1, 0x480]), 0,
        'no device of the type holds the element');
    assert.equal(m.winmm.mciGetDeviceIDFromElementIDW.handler([1, putWide('cdaudio', 0x400)]), 0);

    // TRUE with the text for an MCI error, FALSE for a code MCI has none for.
    m.memory.fill(0x55, 0x700, 0x800);
    assert.equal(m.winmm.mciGetErrorStringA.handler([MCIERR_CANNOT_LOAD_DRIVER, 0x700, 128]), 1);
    const text = String.fromCharCode(...m.memory.slice(0x700, m.memory.indexOf(0, 0x700)));
    assert.ok(text.length > 10, `MCIERR_CANNOT_LOAD_DRIVER reads as "${text}"`);
    assert.equal(m.winmm.mciGetErrorStringW.handler([MCIERR_CANNOT_LOAD_DRIVER, 0x800, 128]), 1);
    assert.equal(wideAt(0x800), text, 'the same text in UTF-16');
    m.memory.fill(0x55, 0x700, 0x710);
    assert.equal(m.winmm.mciGetErrorStringA.handler([MCIERR_CANNOT_LOAD_DRIVER, 0x700, 5]), 1);
    assert.deepEqual([...m.memory.slice(0x700, 0x706)],
        [...text.slice(0, 4)].map(c=>c.charCodeAt(0)).concat([0, 0x55]), 'cut to the buffer');
    for (const unknown of [5, 256 + 27, MCIERR_CUSTOM_DRIVER_BASE + 1])
    {
        m.memory.fill(0x55, 0x700, 0x710);
        assert.equal(m.winmm.mciGetErrorStringA.handler([unknown, 0x700, 128]), 0, `${unknown}`);
        assert.equal(m.memory[0x700], 0x55, 'and the buffer is left alone');
    }
    assert.deepEqual(['mciSendCommandW', 'mciGetDeviceIDFromElementIDA',
        'mciGetDeviceIDFromElementIDW', 'mciGetErrorStringA', 'mciGetErrorStringW']
        .map(name=>argBytesOf(m.winmm[name])), [16, 8, 8, 12, 12]);
});

test('a machine with no MIDI input and no joystick says so on every call', ()=>{
    // midi.c: midiInOpen past the last device, the mapper included, is
    // MMSYSERR_BADDEVICEID; joystick.c: an id no slot answers to is JOYERR_PARMS.
    const m = machine();
    const MMSYSERR_BADDEVICEID = 2;
    const MMSYSERR_INVALHANDLE = 5;
    const JOYERR_PARMS = 165;
    assert.equal(m.winmm.midiInGetNumDevs.handler([]), 0);
    assert.equal(m.winmm.midiInOpen.handler([0x400, 0, 0, 0, 0]), MMSYSERR_BADDEVICEID);
    assert.equal(m.winmm.midiInOpen.handler([0x400, 0xffffffff, 0, 0, 0]), MMSYSERR_BADDEVICEID,
        'MIDIMAPPER');
    assert.equal(m.winmm.midiInGetDevCapsA.handler([0, 0x400, 76]), MMSYSERR_BADDEVICEID);
    assert.equal(m.winmm.midiInGetDevCapsW.handler([0, 0x400, 76]), MMSYSERR_BADDEVICEID);
    for (const name of ['midiInClose', 'midiInStart', 'midiInStop', 'midiInReset',
        'midiInAddBuffer', 'midiInPrepareHeader', 'midiInUnprepareHeader', 'midiInGetID',
        'midiInMessage'])
    {
        assert.equal(m.winmm[name].handler([0x1234, 0, 0, 0]), MMSYSERR_INVALHANDLE, name);
    }
    assert.equal(m.winmm.joyGetPos.handler([0, 0x400]), JOYERR_PARMS);
    assert.deepEqual(['midiInGetNumDevs', 'midiInOpen', 'midiInGetDevCapsA', 'midiInGetDevCapsW',
        'midiInClose', 'midiInStart', 'midiInStop', 'midiInReset', 'midiInAddBuffer',
        'midiInPrepareHeader', 'midiInUnprepareHeader', 'midiInGetID', 'midiInMessage',
        'joyGetPos'].map(name=>argBytesOf(m.winmm[name])),
    [0, 20, 12, 12, 4, 4, 4, 4, 12, 12, 12, 8, 16, 8]);
});

test('joyConfigChanged takes the notice: no joystick has settings to reread', ()=>{
    const m = machine();
    assert.equal(argBytesOf(m.winmm.joyConfigChanged), 4);
    assert.equal(m.winmm.joyConfigChanged.handler([0]), 0, 'JOYERR_NOERROR');
});

test('waveOutOpen judges a format by Windows\' rules, through the mapper or straight to the device',
    async()=>{
        const { judgeWaveFormat } = await import('./functions.js');
        const { expandG711 } = await import('./wave.js');
        /** @param {number} tag @param {number} channels @param {number} bits @param {number} [valid] */
        const format = (tag, channels, bits, valid = bits)=>{
            const bytes = new Uint8Array(40);
            const view = new DataView(bytes.buffer);
            const block = channels * bits / 8;
            view.setUint16(0, tag > 0xff ? 0xfffe : tag, true);
            view.setUint16(2, channels, true);
            view.setUint32(4, 48000, true);
            view.setUint32(8, block * 48000, true);
            view.setUint16(12, block, true);
            view.setUint16(14, bits, true);
            view.setUint16(16, 22, true);
            view.setUint16(18, valid, true);
            view.setUint32(24, tag > 0xff ? tag >> 8 : 0, true);
            bytes.set([0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 28);
            return bytes;
        };
        assert.equal(judgeWaveFormat(format(1, 2, 16), false).result, 0, 'PCM');
        assert.equal(judgeWaveFormat(format(3 << 8, 2, 32), false).result, 0, 'extensible float');
        assert.equal(judgeWaveFormat(format(1 << 8, 2, 32, 24), true).result, 0, '24 valid in 32');
        assert.equal(judgeWaveFormat(format(1, 4, 16), false).result, 32, 'a plain format of four');
        assert.equal(judgeWaveFormat(format(6, 1, 8), false).result, 0, 'A-law, by the mapper');
        assert.equal(judgeWaveFormat(format(6, 1, 8), true).result, 32, 'not to the device');
        assert.equal(judgeWaveFormat(format(1 << 8, 1, 40), true).result, 11, 'no device has 40');
        assert.equal(judgeWaveFormat(format(1 << 8, 1, 40), false).result, 32);
        assert.deepEqual([0xd5, 0x55].map(byte=>expandG711(byte, true)), [8, -8], 'A-law');
        assert.deepEqual([0xff, 0x80, 0x00].map(byte=>expandG711(byte, false)), [0, 32124, -32124],
            'mu-law');
    });

test('in a 64-bit process waveOutOpen hands its HWAVEOUT out whole and a wavehdr past 4 GiB'
    + ' is prepared where it lies', ()=>{
    const base = 2 ** 32;
    const memory = new Uint8Array(0x1000);
    const guest = guestOver(memory, 8, [], 0, base);
    let clock = 0;
    const winmm = /** @type {any} */ (createWinmmFunctions({ guest, now: ()=>clock })).table;
    // WAVEFORMATEX: PCM, mono, 8 kHz, 8 bits.
    guest.set32s(base + 0x100, [1 | 1 << 16, 8000, 8000, 1 | 8 << 16]);
    const out = base + 0x200;
    guest.set32(out + 4, 0xffffffff);
    assert.equal(winmm.waveOutOpen.handler([out, 0, base + 0x100, 0, 0, 0]), 0);
    const device = guest.ptr(out);
    assert.ok(device > 0 && device < 2 ** 32, 'HWAVEOUT, eight bytes');
    const wavehdr = base + 0x300;
    assert.equal(winmm.waveOutPrepareHeader.handler([device, wavehdr, 32]), 11,
        'a 32-bit WAVEHDR\'s size is short: 48 bytes here');
    assert.equal(winmm.waveOutPrepareHeader.handler([device, wavehdr, 48]), 0);
    assert.equal(guest.u32(wavehdr + 24) & WHDR_PREPARED, WHDR_PREPARED);
    guest.setPtr(wavehdr, base + 0x400);
    guest.set32(wavehdr + 8, 80);
    assert.equal(winmm.waveOutWrite.handler([device, wavehdr, 48]), 0);
    clock += 9;
    winmm.waveOutGetID.handler([device, base + 0x210]);
    assert.equal(guest.u32(wavehdr + 24) & WHDR_DONE, 0, 'eighty bytes last ten milliseconds');
    clock += 1;
    winmm.waveOutGetID.handler([device, base + 0x210]);
    assert.equal(guest.u32(wavehdr + 24) & WHDR_DONE, WHDR_DONE);
    assert.equal(winmm.waveOutUnprepareHeader.handler([device, wavehdr, 48]), 0);
    assert.equal(guest.u32(wavehdr + 24) & WHDR_PREPARED, 0);
});

for (const [why, held] of /** @type {const} */ ([['every slot of the output held', true],
    ['the sound device standing', false]]))
{
    test(`waveOut gives back a second of buffers in a second, ${why}`, async()=>{
        const { createMixer } = await import('../../audio/output/mixer.js');
        const { SLOTS, mixBlock, playedTable } = await import('../../audio/output/mix.js');
        const memory = new Uint8Array(0x10000);
        let clock = 0;
        const guest = guestOver(memory);
        const mixer = createMixer({ made: soundMemory(), sampleRate: 48000, now: ()=>clock });
        const played = playedTable(mixer.table);
        Array.from({ length: held ? SLOTS : 0 }, ()=>mixer.open({ sampleRate: 48000,
            channels: 2, bitsPerSample: 16 }));
        const wave = /** @type {any} */ (createWinmmFunctions({ guest, now: ()=>clock,
            output: ()=>mixer }));
        const winmm = wave.table;
        // WAVEFORMATEX: PCM, stereo, 48000 Hz, 16 bits; four buffers of 10 ms.
        guest.set32s(0x100, [1 | 2 << 16, 48000, 48000 * 4, 4 | 16 << 16]);
        assert.equal(winmm.waveOutOpen.handler([0x200, 0, 0x100, 0, 0, 0]), 0);
        const device = guest.ptr(0x200);
        const headers = [0x300, 0x340, 0x380, 0x3c0];
        for (const at of headers)
        {
            guest.set32s(at, [0x1000, 1920]);
            winmm.waveOutPrepareHeader.handler([device, at, 32]);
            assert.equal(winmm.waveOutWrite.handler([device, at, 32]), 0);
        }
        const block = new Float32Array(240 * 2);
        let back = 0;
        for (let ms = 5; ms <= 3000; ms += 5)
        {
            clock += 5;
            held && mixBlock(played, block, 240);
            mixer.pump();
            wave.tick();
            for (const at of headers.filter(one=>(guest.u32(one + 16) & WHDR_DONE) !== 0))
            {
                back += ms > 1000 ? 1 : 0;
                assert.equal(winmm.waveOutWrite.handler([device, at, 32]), 0);
            }
        }
        assert.ok(back >= 196 && back <= 204, `${back} buffers of 10 ms in two seconds`);
    });
}
