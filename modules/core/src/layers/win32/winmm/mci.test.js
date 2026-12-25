/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMixer } from '../../audio/output/mixer.js';
import { soundMemory } from '../../audio/output/sound.fixture.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf, shapeOf } from '../../../system/signature.js';
import { createWinmmFunctions } from './functions.js';
import { MCIERR, mciInteger } from './mci-words.js';

const MCI_ALL_DEVICE_ID = 0xffffffff;
const MM_MCINOTIFY = 0x3b9;
const [SUCCESSFUL, SUPERSEDED, ABORTED] = [1, 2, 4];
const HWND = 0x55;

/** Two seconds of 8 kHz mono 8-bit sound as a WAVE file: 16000 bytes. */
const twoSeconds = new Uint8Array(new Uint32Array([0x46464952, 36 + 16000, 0x45564157, 0x20746d66,
    16, 1 | 1 << 16, 8000, 8000, 1 | 8 << 16, 0x61746164, 16000,
    ...new Array(4000).fill(0x90909090)]).buffer);

/**
 * winmm's MCI calls over one file, `C:\\sound.wav`, on a clock the test moves.
 *
 * @param {4 | 8} [width] @param {boolean} [standing]  its tracks are the mixer's own, whose
 *     device takes nothing
 */
function machine(width = 4, standing = false){
    const memory = new Uint8Array(0x40000);
    const guest = guestOver(memory, width);
    let now = 0;
    let next = 0x10000;
    /** @type {Set<number>} */
    const live = new Set();
    /** @type {number[][]} */
    const posted = [];
    /** @type {{ written: number, closed: boolean }[]} */
    const tracks = [];
    const allocate = (/** @type {number} */ bytes)=>{
        const at = next;
        next += (bytes + 15) & ~15;
        live.add(at);
        return at;
    };
    const mixer = createMixer({ made: soundMemory(), now: ()=>now });
    const winmm = createWinmmFunctions({
        guest, now: ()=>now, allocate, free: at=>void live.delete(at),
        readFile: async name=>{
            if (name !== 'C:\\sound.wav')
            {
                return null;
            }
            const at = allocate(twoSeconds.length);
            memory.set(twoSeconds, at);
            return { at, size: twoSeconds.length };
        },
        postMessage: (hwnd, message, flag, id)=>posted.push([hwnd, message, flag, id]),
        output: ()=>(standing ? mixer : {
            open(){
                const track = { written: 0, closed: false,
                    write(/** @type {Uint8Array} */ bytes){
                        track.written += bytes.length;
                    },
                    close(){
                        track.closed = true;
                    } };
                tracks.push(track);
                return track;
            },
        }),
    });
    const table = /** @type {any} */ (winmm.table);
    /** mciSendString: the error, or the text of a success. @param {string} command */
    const send = async command=>{
        guest.writeAnsi(0x400, command);
        const error = await table.mciSendStringA.handler([0x400, 0x800, 0x80, HWND]);
        return error === 0 ? guest.cstr(0x800, 0x80) : error;
    };
    return { table, guest, send, posted, tracks, live, advance: (/** @type {number} */ ms)=>{
        now += ms;
        mixer.pump();
        winmm.tick();
    } };
}

test('a wave file is played from and to a position, and says where it stands', async()=>{
    // Wine's mci.c test_playWAVE.
    const m = machine();
    assert.equal(await m.send('open C:\\sound.wav alias s notify'), '1');
    assert.deepEqual(m.posted.splice(0), [[HWND, MM_MCINOTIFY, SUCCESSFUL, 1]]);
    assert.equal(m.live.size, 1, 'one block in the heap holds the sound');
    assert.equal(await m.send('status s length'), '2000');
    assert.equal(await m.send('status s mode'), 'stopped');
    assert.equal(await m.send('play s from 250 to 0'), MCIERR.OUTOFRANGE);
    assert.equal(await m.send('play s to 3000'), MCIERR.OUTOFRANGE);
    assert.equal(await m.send('play s from 0x10'), MCIERR.BAD_INTEGER);
    assert.equal(await m.send('play s from 500 to 220:5 notify'), '', '220:5 is 1500');
    assert.equal(m.tracks.at(-1)?.written, 8000, 'the second between 500 and 1500 ms');
    m.advance(400);
    assert.equal(await m.send('status s position'), '900');
    assert.equal(await m.send('status s mode'), 'playing');
    assert.deepEqual(m.posted, []);
    m.advance(700);
    assert.equal(await m.send('status s mode'), 'stopped');
    assert.equal(await m.send('status s position'), '1500');
    assert.deepEqual(m.posted.splice(0), [[HWND, MM_MCINOTIFY, SUCCESSFUL, 1]], 'at its end');
    assert.equal(await m.send('play s to 1000'), MCIERR.OUTOFRANGE, 'not to before where it is');
    assert.equal(await m.send('set s time format bytes'), '');
    assert.equal(await m.send('status s position'), '12000');
    assert.equal(await m.send('set s time format fortnights'), MCIERR.BAD_CONSTANT);
    assert.equal(await m.send('set s channels 2'), MCIERR.NONAPPLICABLE_FUNCTION);
    assert.equal(await m.send('seek s to end'), '');
    assert.equal(await m.send('status s position'), '16000');
    assert.equal(await m.send('record s'), MCIERR.WAVE_INPUTSUNSUITABLE);
    assert.equal(await m.send('close s'), '');
    assert.ok(m.tracks.every(track=>track.closed));
    assert.equal(m.live.size, 0);
    assert.equal(await m.send('close s'), MCIERR.INVALID_DEVICE_NAME);
});

test('a wait lasts the play, or until another call cuts it short', async()=>{
    // Wine's mci.c test_asyncWAVE.
    const m = machine();
    await m.send('open C:\\sound.wav alias s');
    /** @type {any[]} */
    const over = [];
    const waited = m.send('play s wait notify').then(answer=>over.push(answer));
    m.advance(1999);
    await m.send('status s mode');
    assert.deepEqual(over, []);
    m.advance(1);
    await waited;
    assert.deepEqual([over, m.posted.splice(0)], [[''], [[HWND, MM_MCINOTIFY, SUCCESSFUL, 1]]]);
    for (const cut of ['stop s', 'seek s to 100', 'play s from 0 to 1500', 'close s'])
    {
        const waiting = m.send('play s from 0 wait notify');
        m.advance(500);
        await m.send(cut);
        assert.equal(await waiting, '', cut);
        assert.deepEqual(m.posted.splice(0), [[HWND, MM_MCINOTIFY, ABORTED, 1]], cut);
    }
    await m.send('open C:\\sound.wav alias s');
    await m.send('play s notify');
    m.advance(500);
    assert.equal(await m.send('pause s'), '');
    assert.equal(await m.send('status s mode'), 'paused');
    m.advance(500);
    assert.equal(await m.send('status s position'), '500');
    await m.send('resume s');
    m.advance(1499);
    assert.equal(await m.send('status s mode'), 'playing');
    m.advance(1);
    assert.equal(await m.send('status s mode'), 'stopped');
    assert.deepEqual(m.posted, [[HWND, MM_MCINOTIFY, SUCCESSFUL, 1]], 'the play\'s, at its end');
});

test('a call that waits for a sound returns though the page\'s sound never starts', async()=>{
    const m = machine(4, true);
    // The page has stood unclicked a while: nothing took a block of the mixer's.
    m.advance(1000);
    await m.send('open C:\\sound.wav alias s');
    m.guest.writeAnsi(0x600, 'C:\\sound.wav');
    for (const [what, call] of /** @type {[string, () => Promise<any>][]} */ ([
        ['play s from 0 wait', ()=>m.send('play s from 0 wait')],
        ['PlaySound', ()=>m.table.PlaySoundA.handler([0x600, 0, 0x20000])]]))
    {
        let over = false;
        const waited = call().then(()=>{
            over = true;
        });
        await new Promise(resolve=>void setImmediate(resolve));
        m.advance(1999);
        await new Promise(resolve=>void setImmediate(resolve));
        assert.equal(over, false, what);
        m.advance(1);
        await waited;
    }
});

test('a play\'s notice waits for its end through a pause and through a play to the same end',
    async()=>{
        // MM_MCINOTIFY's page, and Wine's mci.c test_asyncWAVE (:1028, :1082, :1118, :1148).
        const m = machine();
        const told = ()=>m.posted.splice(0).map(([, , flag])=>flag);
        await m.send('open C:\\sound.wav alias s');
        const play = async()=>{
            assert.equal(await m.send('play s from 0 to 1000 notify'), '');
            m.advance(200);
        };
        await play();
        for (const command of ['pause s', 'status s mode', 'resume s', 'pause s'])
        {
            await m.send(command);
            assert.deepEqual(told(), [], command);
        }
        await m.send('close s');
        assert.deepEqual(told(), [ABORTED], 'closed while paused');

        await m.send('open C:\\sound.wav alias s');
        await play();
        await m.send('pause s');
        await m.send('status s mode notify');
        assert.deepEqual(told(), [SUPERSEDED, SUCCESSFUL], 'another command asked for a notice');
        await m.send('resume s');
        m.advance(1000);
        assert.deepEqual(told(), [], 'superseded, it is not told again');

        await play();
        assert.equal(await m.send('info s nothing notify'), MCIERR.UNRECOGNIZED_KEYWORD);
        assert.deepEqual(told(), [], 'a command that failed asked for none');
        await play();
        assert.deepEqual(told(), [SUPERSEDED], 'played to the same end, with a notice');
        await m.send('play s from 100 to 1000');
        assert.deepEqual(told(), [], 'and without one: the notice stays');
        m.advance(900);
        assert.deepEqual(told(), [SUCCESSFUL]);

        for (const command of ['play s from 0 to 500 notify', 'stop s notify',
            'seek s to 0 notify'])
        {
            await play();
            await m.send(command);
            assert.deepEqual(told().slice(0, 1), [ABORTED], `${command}: not also superseded`);
            m.advance(1000);
            assert.deepEqual(told().filter(flag=>flag !== SUCCESSFUL), [], command);
        }
        m.guest.writeAnsi(0x400, 'pause s notify');
        await play();
        assert.equal(await m.table.mciSendStringA.handler([0x400, 0, 0, 0]), 0);
        assert.deepEqual(told(), [SUPERSEDED], 'by a command with no window to tell');
    });

test('a wait lasts through a pause, and an own file played again stays open to its end',
    async()=>{
        const m = machine();
        await m.send('open C:\\sound.wav alias s');
        let over = false;
        const waiting = m.send('play s wait').then(()=>{
            over = true;
        });
        m.advance(500);
        await m.send('pause s');
        await m.send('play s');
        m.advance(1499);
        await m.send('status s mode');
        assert.equal(over, false);
        m.advance(1);
        await waiting;
        await m.send('close s');

        await m.send('play C:\\sound.wav to 1000');
        m.advance(500);
        await m.send('play C:\\sound.wav from 0');
        m.advance(1999);
        assert.equal(await m.send('sysinfo all quantity open'), '1');
        assert.equal(m.live.size, 1, 'its samples are held while they play');
        m.advance(1);
        assert.equal(await m.send('sysinfo all quantity open'), '0');
        assert.equal(m.live.size, 0);
    });

test('a device is named by type, by type!element, by its file, and new needs an alias', async()=>{
    // Wine's mci.c test_openCloseWAVE.
    const m = machine();
    for (const [command, error] of /** @type {[string, number][]} */ ([
        ['open new type waveaudio', MCIERR.NEW_REQUIRES_ALIAS],
        ['open new type waveaudio alias r shareable', MCIERR.UNSUPPORTED_FUNCTION],
        ['open no-such-file.wav alias y', MCIERR.FILE_NOT_FOUND],
        ['open nosuchdevice!x.wav alias n', MCIERR.FILE_NOT_FOUND],
        ['open ! alias no', MCIERR.INVALID_DEVICE_NAME],
        ['open C:\\a.b\\sound alias no', MCIERR.INVALID_DEVICE_NAME],
        ['open cdaudio', MCIERR.CANNOT_LOAD_DRIVER],
        ['open film.avi', MCIERR.CANNOT_LOAD_DRIVER],
        ['open x.xyz', MCIERR.EXTENSION_NOT_FOUND],
        ['open x type nothing', MCIERR.INVALID_DEVICE_NAME],
        ['open all', MCIERR.CANNOT_USE_ALL]]))
    {
        assert.equal(await m.send(command), error, command);
    }
    assert.equal(await m.send('open waveaudio'), '1');
    assert.equal(await m.send('open C:\\sound.wav alias waveaudio'), MCIERR.DUPLICATE_ALIAS,
        'a device opened by its type is aliased by it');
    assert.equal(await m.send('set waveaudio bitspersample 16 channels 2'), '');
    assert.equal(await m.send('status waveaudio alignment'), '4');
    assert.equal(await m.send('open waveaudio!C:\\sound.wav alias two'), '2');
    assert.equal(await m.send('sysinfo all quantity open'), '2');
    assert.equal(await m.send('sysinfo all name 2 open'), 'two');
    assert.equal(await m.send('sysinfo all name 3 open'), MCIERR.OUTOFRANGE);
    assert.equal(await m.send('sysinfo two installname'), 'waveaudio');
    assert.equal(await m.send('sysinfo two quantity'), MCIERR.DEVICE_TYPE_REQUIRED);
    assert.equal(await m.send('stop all'), '');
    assert.equal(await m.send('pause all'), MCIERR.NONAPPLICABLE_FUNCTION, 'their one error');
    assert.equal(await m.send('status all mode'), MCIERR.CANNOT_USE_ALL);
    assert.equal(await m.send('cue output'), MCIERR.UNRECOGNIZED_COMMAND,
        'a device\'s own verb on none');
    assert.equal(await m.send('close waveaudio'), '');
    assert.equal(await m.send('open new type waveaudio alias r'), '1', 'the lowest id free');
    assert.equal(await m.send('close all'), '');
    assert.equal(m.live.size, 0);
});

test('a device named by its file is opened for the command and closed when it is done', async()=>{
    // Wine's mci.c test_AutoOpenWAVE.
    const m = machine();
    const open = ()=>m.send('sysinfo waveaudio quantity open');
    assert.equal(await m.send('play C:\\sound.wav notify'), MCIERR.NOTIFY_ON_AUTO_OPEN);
    assert.equal(await m.send('play C:\\sound.wav'), '');
    assert.equal(await open(), '1', 'open while it plays');
    m.advance(2000);
    assert.equal(await open(), '0', 'and closed at its end');
    assert.equal(await m.send('status C:\\sound.wav length'), '2000');
    assert.equal(await m.send('play C:\\sound.wav to 9999'), MCIERR.OUTOFRANGE);
    assert.equal(await open(), '0');
    assert.equal(m.live.size, 0);
});

test('mciSendCommand is the string form, its answers in the block, at either width', async()=>{
    // Wine's mci.c test_openCloseWAVE and test_recordWAVE; the blocks are byte-packed.
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const m = machine(width);
        const { guest } = m;
        const command = (/** @type {number[]} */ ...args)=>
            m.table.mciSendCommandA.handler([...args, 0x100]);
        const [OPEN, CLOSE, PLAY, SEEK, INFO, CAPS, SET, SYSINFO, STATUS] =
            [0x803, 0x804, 0x806, 0x807, 0x80a, 0x80b, 0x80d, 0x810, 0x814];
        const at = 0x100 + width;
        guest.setPtr(0x100, HWND);
        guest.writeAnsi(0x500, 'waveaudio');
        guest.writeAnsi(0x540, 'C:\\sound.wav');
        guest.writeAnsi(0x580, 'x');
        guest.setPtr(at + 4, 0x500);
        guest.setPtr(at + 4 + width, 0x540);
        guest.setPtr(at + 4 + 2 * width, 0x580);
        assert.equal(await command(0, OPEN, 0x2000 | 0x200 | 0x400 | 1), 0);
        assert.equal(guest.u32(at), 1, 'wDeviceID');
        assert.deepEqual(m.posted.splice(0), [[HWND, MM_MCINOTIFY, SUCCESSFUL, 1]]);
        guest.setPtr(at + 4, 0x20a);
        assert.equal(await command(0, OPEN, 0x3000), 0, 'by MCI_DEVTYPE_WAVEFORM_AUDIO');
        assert.equal(await command(guest.u32(at), CLOSE, 0), 0);

        const status = async(/** @type {number} */ item)=>{
            guest.set32(at + width, item);
            const error = await command(1, STATUS, 0x100);
            return error === 0 ? guest.ptr(at) : -error;
        };
        assert.equal(await status(4), 525, 'MCI_MODE_STOP');
        assert.equal(await status(6), 0, 'MCI_FORMAT_MILLISECONDS');
        assert.equal(await status(0x4008), 8, 'MCI_WAVE_STATUS_BITSPERSAMPLE');
        assert.equal(await status(99), -MCIERR.UNSUPPORTED_FUNCTION);
        guest.set32(at + 4, 4);
        assert.equal(await command(1, CAPS, 0x100), 0);
        assert.equal(guest.u32(at), 0x20a, 'MCI_GETDEVCAPS_DEVICE_TYPE');

        guest.set32(at, 8);
        assert.equal(await command(1, SET, 0x400), 0, 'MCI_FORMAT_BYTES');
        guest.set32(at, 4000);
        guest.set32(at + 4, 8000);
        assert.equal(await command(1, PLAY, 4 | 8), 0);
        assert.equal(m.tracks.at(-1)?.written, 4000);
        m.advance(100);
        assert.equal(await status(2), 4800);
        assert.equal(await status(4), 526, 'MCI_MODE_PLAY');
        assert.equal(await command(1, SEEK, 0x100), 0);
        assert.equal(await status(2), 0);
        assert.equal(await command(1, PLAY, 0x20000), 0);

        guest.setPtr(at, 0x600);
        guest.set32(at + width, 64);
        assert.equal(await command(1, INFO, 0x200), 0);
        assert.equal(guest.cstr(0x600, 64), 'C:\\sound.wav');
        assert.equal(await command(MCI_ALL_DEVICE_ID, SYSINFO, 0x100 | 0x200), 0);
        assert.equal(guest.u32(0x600), 1, 'one open, as a DWORD');
        guest.set32(at + width, 3);
        assert.equal(await command(MCI_ALL_DEVICE_ID, SYSINFO, 0x100), MCIERR.PARAM_OVERFLOW);
        assert.equal(await command(7, STATUS, 0x100), MCIERR.INVALID_DEVICE_ID);
        assert.equal(await command(1, 0x841, 0), MCIERR.UNSUPPORTED_FUNCTION, 'MCI_WINDOW');
        const { mciSendCommandA } = m.table;
        assert.equal(await mciSendCommandA.handler([1, STATUS, 0x100, 0]),
            MCIERR.NULL_PARAMETER_BLOCK);
        assert.equal(await mciSendCommandA.handler([1, CLOSE, 0, 0]), 0);
        assert.equal(m.live.size, 0);
        for (const spec of [mciSendCommandA, m.table.mciSendCommandW])
        {
            assert.equal(argBytesOf(spec), 16);
            assert.equal(shapeOf(spec).numbers?.[3], 'uptr', 'a block past 4 GiB is read there');
        }
    }
});

test('sysinfo is refused where it does not fit, the buffer left alone', ()=>{
    const m = machine();
    m.guest.writeAnsi(0x400, 'sysinfo all name 1');
    m.guest.writeAnsi(0x800, 'before');
    const ask = (/** @type {number} */ room)=>
        m.table.mciSendStringA.handler([0x400, 0x800, room, 0]);
    assert.equal(ask(9), MCIERR.PARAM_OVERFLOW);
    assert.equal(m.guest.cstr(0x800, 16), 'before');
    assert.equal(ask(10), 0);
    assert.equal(m.guest.cstr(0x800, 16), 'waveaudio');
});

test('sysinfo tells the window that asked, where it had an answer', async()=>{
    // Wine's mci.c:471, :1184 and :1220.
    const m = machine();
    await m.send('open C:\\sound.wav alias s');
    assert.equal(await m.send('sysinfo waveaudio name 1 open notify'), 's');
    assert.deepEqual(m.posted.splice(0), [[HWND, MM_MCINOTIFY, SUCCESSFUL, 0]]);
    assert.equal(await m.send('sysinfo waveaudio notify name 2 open'), MCIERR.OUTOFRANGE);
    assert.deepEqual(m.posted, []);
});

test('an MCI integer is decimal or bytes with colons between, never hexadecimal', ()=>{
    for (const [word, value] of /** @type {[string | undefined, number | null][]} */ ([
        ['250', 250], ['-1', -1], [':1', 256], ['250::', 250], ['220:5:0', 1500], ['0xfa', null],
        ['0:0:0:0:0', null], ['256:0:0:0', null], [':', null], ['', null], [undefined, null]]))
    {
        assert.equal(mciInteger(word), value, word);
    }
});
