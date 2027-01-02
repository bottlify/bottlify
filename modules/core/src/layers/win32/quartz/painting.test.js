/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What a video renderer draws on its window, and when. */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { testRun as run } from '../../../system/byte-run.fixture.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { AM_MEDIA_TYPE, VIDEOINFOHEADER } from '../common/media-type.js';
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { createComObject } from '../ole32/objects.js';
import { MEDIASUBTYPE } from './colorspace.js';
import { createFilterBase, FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO } from './filter.js';
import { IID_IBASIC_VIDEO } from './interfaces.js';
import { createPassThru } from './passthru.js';
import { createRenderers } from './renderers.js';
import { fourcc, imageSize } from '../mfplat/formats.js';

const CLSID_VIDEO_RENDERER = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
const IID_IBASE_FILTER = '{56A86895-0AD4-11CE-B03A-0020AF0BA770}';
const IID_IPIN = '{56A86891-0AD4-11CE-B03A-0020AF0BA770}';
const IID_IMEM_INPUT_PIN = '{56A8689D-0AD4-11CE-B03A-0020AF0BA770}';
const [HWND, HDC, SRCCOPY, WM_PAINT] = [0x8100, 0x55, 0xcc0020, 0x0f];
const TIME_NOT_SET = 0x80040249;
const WIDTH = 8;
const HEIGHT = 6;
/** Everything asked of the kernel's turns has had its turn. */
const settled = ()=>new Promise(done=>setTimeout(done, 5));

/**
 * A renderer with a window that says what is drawn on it, connected to a 24-bit film, over a clock
 * a test moves.
 *
 * @param {4 | 8} width @param {number} [rows]  negative for a picture from its top
 * @param {{ sub: string, compression: number, bits: number, bytes: number,
 *     apart?: boolean }} [kind]  not 24 bits of blue, green and red; `apart`, in frames that do not
 *     lie together
 */
async function film(width, rows = HEIGHT, kind = { sub: MEDIASUBTYPE.RGB24, compression: 0,
    bits: 24, bytes: WIDTH * 3 * HEIGHT })
{
    const place = run.place(1 << 16);
    const memory = new Uint8Array(run.memory.buffer, place, 1 << 16).fill(0);
    const guest = guestOver(memory, width);
    let next = 0x100;
    const allocate = (/** @type {number} */ bytes)=>{
        const at = next;
        next += bytes + 15 & ~15;
        return at;
    };
    /** @type {Map<number, (args: number[]) => number>} */
    const entries = new Map();
    /** @param {Record<number, (args: number[]) => number>} slots */
    const object = slots=>{
        const [self, table] = [allocate(width), allocate(width * 32)];
        guest.setPtr(self, table);
        for (let slot = 0; slot < 32; slot++)
        {
            entries.set(table + slot * width + 1, slots[slot] ?? (()=>0));
            guest.setPtr(table + slot * width, table + slot * width + 1);
        }
        return self;
    };
    /** @type {any[][]} */
    const drawn = [];
    /** @type {string[]} */
    const asked = [];
    /** @type {any} */
    let procedure = null;
    const windows = {
        register: (/** @type {any} */ definition)=>{
            ({ procedure } = definition);
        },
        controls: { popup: ()=>HWND, show: ()=>0, destroy: ()=>1, defWindowProc: ()=>77 },
        user: (/** @type {string} */ name)=>{
            asked.push(name);
            return name === 'GetDC' || name === 'BeginPaint' ? HDC : 1;
        },
        gdi: (/** @type {string} */ name, /** @type {number[]} */ args)=>{
            name === 'StretchDIBits' && drawn.push([name, ...args]);
            return 1;
        },
    };
    let now = 0;
    /** @type {{ due: number, fired: () => void }[]} */
    const timers = [];
    /** @param {number} due @param {number} _period @param {() => void} fired */
    const arm = (due, _period, fired)=>{
        const timer = { due, fired };
        timers.push(timer);
        return { cancel: ()=>{
            timers.includes(timer) && timers.splice(timers.indexOf(timer), 1);
        } };
    };
    const clock = { now: ()=>now, at: arm };
    const reference = object({ 3: ([, out])=>{
        guest.set64(out, now * 10_000);
        return 0;
    } });
    /** @type {any} */
    const host = { guest, allocate, free: ()=>{}, windows: ()=>windows, currentThread: ()=>null,
        pinned: { place: (/** @type {number} */ address)=>(kind.apart && address === 0x4000 ? -1
            : place + address), free: ()=>{} },
        callGuest: async(/** @type {number} */ at, /** @type {number[]} */ args)=>
            /** @type {(args: number[]) => number} */ (entries.get(at))(args),
        publish: ()=>1, createInstance: ()=>0, divergence: ()=>0 };
    const base = createFilterBase(host);
    const make = createRenderers(base, host, createPassThru(base, host), /** @type {any} */ (clock))
        .get(CLSID_VIDEO_RENDERER);
    assert.ok(make);
    const renderer = createComObject(CLSID_VIDEO_RENDERER, make());
    const input = renderer.state.pins[0].object;
    const call = (/** @type {any} */ on, /** @type {string} */ iid, /** @type {string} */ name,
        /** @type {number[]} */ ...args)=>on.interfaceFor(iid).methods.find(
        (/** @type {any} */ m)=>m.name === name).invoke(on, args);

    const media = AM_MEDIA_TYPE.at(width);
    const type = allocate(media.SIZE);
    guest.setGuid(type + media.majortype, MEDIATYPE_VIDEO);
    guest.setGuid(type + media.subtype, kind.sub);
    guest.setGuid(type + media.formattype, FORMAT_VIDEO_INFO);
    const format = allocate(VIDEOINFOHEADER.SIZE);
    const header = format + VIDEOINFOHEADER.bmiHeader;
    guest.set32(header + B.biSize, B.SIZE);
    guest.set32(header + B.biWidth, WIDTH);
    guest.set32(header + B.biHeight, rows);
    guest.set16(header + B.biPlanes, 1);
    guest.set16(header + B.biBitCount, kind.bits);
    guest.set32(header + B.biCompression, kind.compression);
    guest.setPtr(type + media.pbFormat, format);
    guest.set32(type + media.cbFormat, VIDEOINFOHEADER.SIZE);
    assert.equal(await call(input, IID_IPIN, 'ReceiveConnection',
        object({ 9: ([, at])=>{
            guest.set32(at, 1);
            return 0;
        } }), type), 0);

    /** A sample, from `start` milliseconds of the stream where it has a time.
     * @param {number} bits @param {number | null} [start] */
    const sample = (bits, start = null)=>object({
        3: ([, out])=>{
            guest.setPtr(out, bits);
            return 0;
        },
        5: ([, from, to])=>{
            if (start === null)
            {
                return TIME_NOT_SET;
            }
            guest.set64(from, start * 10_000);
            guest.set64(to, (start + 40) * 10_000);
            return 0;
        },
        11: ()=>kind.bytes,
    });
    return { guest, drawn, asked, timers, sample, renderer,
        /** @param {string} name @param {number[]} args */
        filter: (name, ...args)=>call(renderer, IID_IBASE_FILTER, name, ...args),
        /** @param {string} name @param {number[]} args */
        basic: (name, ...args)=>call(renderer, IID_IBASIC_VIDEO, name, ...args),
        /** @param {string} name @param {number[]} args */
        pin: (name, ...args)=>call(input, IID_IPIN, name, ...args),
        /** @param {number} at */
        receive: at=>/** @type {Promise<number>} */ (call(input, IID_IMEM_INPUT_PIN, 'Receive', at)),
        withClock: ()=>call(renderer, IID_IBASE_FILTER, 'SetSyncSource', reference),
        /** @param {number} message @param {number} [lParam] */
        send: (message, lParam = 0)=>procedure({ hwnd: HWND }, { message, wParam: 0, lParam }),
        /** @param {number} to */
        async until(to){
            now = to;
            timers.filter(({ due })=>due <= now).forEach(timer=>{
                timers.splice(timers.indexOf(timer), 1);
                timer.fired();
            });
            await settled();
        } };
}

testAtWidths('a frame is drawn on the renderer\'s window as it comes', async width=>{
    const f = await film(width);
    await f.filter('Run', 0, 0);
    assert.equal(await f.receive(f.sample(0x4000)), 0);
    assert.equal(f.drawn.length, 1);
    const [name, hdc, x, y, w, h, fromX, fromY, fromW, fromH, bits, info, usage, rop] = f.drawn[0];
    assert.deepEqual([name, hdc, x, y, w, h, fromX, fromY, fromW, fromH, bits, usage, rop],
        ['StretchDIBits', HDC, 0, 0, WIDTH, HEIGHT, 0, 0, WIDTH, HEIGHT, 0x4000, 0, SRCCOPY]);
    // The bitmap's own header, in the program's memory.
    assert.deepEqual([f.guest.u32(info), f.guest.i32(info + B.biWidth),
        f.guest.i32(info + B.biHeight), f.guest.u16(info + B.biBitCount)],
    [B.SIZE, WIDTH, HEIGHT, 24]);
    assert.deepEqual(f.asked, ['GetDC', 'ReleaseDC']);
});

for (const rows of [HEIGHT, -HEIGHT])
{
    test(`a part of a picture is drawn where it is placed (${rows} rows)`, async()=>{
        const f = await film(4, rows);
        await f.filter('Run', 0, 0);
        assert.equal(await f.basic('SetSourcePosition', 2, 1, 4, 3), 0);
        assert.equal(await f.basic('SetDestinationPosition', 10, 20, 40, 30), 0);
        await f.receive(f.sample(0x4000));
        // Counted from the picture's last row, of a stretched one either way up.
        assert.deepEqual(f.drawn[0].slice(2, 10), [10, 20, 40, 30, 2, 2, 4, 3]);
    });
}

test('a picture with no place of its own fills the window', async()=>{
    const f = await film(4);
    await f.filter('Run', 0, 0);
    f.send(5, 90 << 16 | 120);
    await f.receive(f.sample(0x4000));
    assert.deepEqual(f.drawn[0].slice(2, 6), [0, 0, 120, 90]);
});

test('a paused renderer draws the frame it holds, again when its window asks', async()=>{
    const f = await film(4);
    await f.filter('Pause');
    assert.equal(await f.send(WM_PAINT), 77, 'nothing held: as any window');
    const held = f.receive(f.sample(0x4000));
    await settled();
    assert.equal(f.drawn.length, 1);
    assert.equal(await f.send(WM_PAINT), 0);
    assert.equal(f.drawn.length, 2);
    assert.deepEqual(f.asked.slice(-2), ['BeginPaint', 'EndPaint']);
    await f.filter('Run', 0, 0);
    assert.equal(await held, 0);
    assert.equal(f.drawn.length, 2, 'not drawn a third time as it runs');
    assert.equal(await f.send(WM_PAINT), 77, 'the sample has gone back');
});

test('a frame waits for its time by the graph\'s clock', async()=>{
    const f = await film(4);
    await f.withClock();
    // The stream's zero is at 100 ms of the clock.
    await f.filter('Run', 1_000_000, 0);
    let back = false;
    const sent = f.receive(f.sample(0x4000, 40)).then(hr=>{
        back = true;
        return hr;
    });
    await settled();
    assert.deepEqual(f.timers.map(({ due })=>due), [140]);
    await f.until(139);
    assert.deepEqual([f.drawn.length, back], [0, false]);
    await f.until(140);
    assert.equal(await sent, 0);
    assert.equal(f.drawn.length, 1);
    // One that is late, and one with no time, are not waited for.
    await f.receive(f.sample(0x4000, 10));
    await f.receive(f.sample(0x4000));
    assert.equal(f.drawn.length, 3);
    assert.equal(f.timers.length, 0);
});

test('a stop or a flush takes a waiting frame back undrawn', async()=>{
    for (const end of ['Stop', 'BeginFlush'])
    {
        const f = await film(4);
        await f.withClock();
        await f.filter('Run', 0, 0);
        const sent = f.receive(f.sample(0x4000, 500));
        await settled();
        assert.equal(f.timers.length, 1);
        await (end === 'Stop' ? f.filter('Stop') : f.pin('BeginFlush'));
        assert.equal(await sent, 0);
        assert.deepEqual([f.drawn.length, f.timers.length], [0, 0], end);
    }
});

test('a frame waiting as the film is paused is drawn and held', async()=>{
    const f = await film(4);
    await f.withClock();
    await f.filter('Run', 0, 0);
    let back = false;
    void f.receive(f.sample(0x4000, 500)).then(()=>{
        back = true;
    });
    await settled();
    await f.filter('Pause');
    await settled();
    assert.deepEqual([f.drawn.length, back, f.timers.length], [1, false, 0]);
    await f.filter('Run', 0, 0);
    await settled();
    assert.equal(back, true);
});

test('a frame whose time has gone by is passed over, but one now and then', async()=>{
    const f = await film(4);
    await f.withClock();
    await f.filter('Run', 0, 0);
    await f.until(1000);
    for (let i = 0; i < 10; i++)
    {
        // Each comes 50 ms after the last and is a second late.
        await f.until(1000 + 50 * i);
        assert.equal(await f.receive(f.sample(0x4000, 50 * i)), 0);
    }
    assert.equal(f.drawn.length, 3);
    assert.deepEqual([f.renderer.state.state2.drawn, f.renderer.state.state2.dropped], [3, 7]);
});

test('a film of luma and colour differences is drawn as the bitmap it is', async()=>{
    for (const [code, compression] of Object.entries({ YV12: 0x32315659, I420: 0x30323449,
        NV12: 0x3231564e, YUY2: 0x32595559, UYVY: 0x59565955 }))
    {
        for (const apart of [false, true])
        {
            const sub = fourcc(code);
            const bytes = /** @type {number} */ (imageSize(sub, WIDTH, HEIGHT));
            const f = await film(4, HEIGHT, { sub, compression, bits: 12, bytes, apart });
            // White, whose differences are none.
            f.guest.fill(0x4000, 128, bytes);
            for (let i = 0; i < WIDTH * HEIGHT; i++)
            {
                f.guest.set8(0x4000 + (code === 'YUY2' ? i * 2 : code === 'UYVY' ? i * 2 + 1 : i),
                    i === 0 ? 16 : 235);
            }
            await f.filter('Run', 0, 0);
            assert.equal(await f.receive(f.sample(0x4000)), 0);
            const [, , , , , , , fromY, , , bits, info] = f.drawn[0];
            const head = (/** @type {number} */ at)=>f.guest.i32(info + at);
            // Its top row comes first, whatever the sign the type's header has.
            assert.deepEqual([head(B.biWidth), head(B.biHeight), f.guest.u16(info + B.biBitCount),
                head(B.biCompression), fromY], [WIDTH, -HEIGHT, 32, 0, 0], code);
            assert.deepEqual([f.guest.u32(bits), f.guest.u32(bits + 4),
                f.guest.u32(bits + 4 * (WIDTH * HEIGHT - 1))], [0, 0xffffff, 0xffffff], code);
        }
    }
});
