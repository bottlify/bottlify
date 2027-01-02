/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { bytesMadeIn } from '../../graphics/opengl/allocation-by-file.fixture.js';
import { createMessageQueue } from './messages.js';
import {
    DEVMODE, DM_PELSHEIGHT, DM_PELSWIDTH, MSG, RECT, WNDCLASSA, WNDCLASSEXA,
} from './structs.js';
import { createWindowFunctions, endEllipsis, lowLevelLayout, watchDispatch } from './windows.js';
import { decodeAnsi } from '../kernel32/locale.js';
import { intersectAreas } from '../gdi32/rects.js';
import { guestOver } from '../common/guest.fixture.js';
import { longCall } from '../common/long-call.fixture.js';
import { paramsOf } from '../common/pointers.js';
import { argBytesOf } from '../../../system/signature.js';
import { testDirectory } from './directory.fixture.js';

const DEVMODEA = DEVMODE.at(4, 1);

/**
 * Guest addresses the fixtures use: far enough apart that nothing overlaps, and
 * above the atom range, since a pointer whose high word is zero is an atom and
 * not a string.
 */
const CLASS_NAME = 0x10000;
const CLASS_STRUCT = 0x10100;
const TITLE = 0x10200;
const MSG_BUFFER = 0x11000;
const RECT_BUFFER = 0x11100;
const TEXT_BUFFER = 0x11200;
const HEAP_BASE = 0x12000;
/** What the bridge names as the thread whose call is being answered. */
const THREAD = { name: 'main' };
const WH_CBT = 5;
const WH_KEYBOARD = 2;
const WH_MOUSE = 7;
const WH_GETMESSAGE = 3;
const HCBT_CREATEWND = 3;
const HCBT_DESTROYWND = 4;
const HCBT_ACTIVATE = 5;
const HCBT_SYSCOMMAND = 8;
const HCBT_SETFOCUS = 9;
const HOOK_PROC = 0x403000;
const OLDER_HOOK_PROC = 0x403100;

const WNDPROC = 0x401000;
const HINSTANCE = 0x400000;

/** Fills a buffer so that "wrote nothing" is distinguishable from "wrote zero". */
const UNTOUCHED = 0xa5a5a5a5;

const WM_DESTROY = 0x0002;
const WM_NCDESTROY = 0x0082;
const WM_CLOSE = 0x0010;
const WM_QUIT = 0x0012;
const WM_KEYDOWN = 0x0100;
const WM_LBUTTONDOWN = 0x0201;
const WM_CHAR = 0x0102;
const WM_PAINT = 0x000f;
const WM_MOVE = 0x0003;
const WM_SIZE = 0x0005;
/** The frame painted before a call that shows a window returns, as Windows XP paints it. */
const WM_NCPAINT = 0x0085;
const WM_WINDOWPOSCHANGING = 0x0046;
const WM_WINDOWPOSCHANGED = 0x0047;
const WM_SHOWWINDOW = 0x0018;
const WM_NCACTIVATE = 0x0086;
const WM_USER = 0x0400;

const PM_NOREMOVE = 0;
const PM_REMOVE = 1;

const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;

const SW_HIDE = 0;
const SW_SHOW = 5;

const GWL_WNDPROC = -4;
const GWL_HWNDPARENT = -8;
const GWL_STYLE = -16;
const GWL_USERDATA = -21;

const CW_USEDEFAULT = 0x80000000;

/**
 * Guest memory as a flat array. The real memory layer hands back views onto the
 * same bytes, so this one does too.
 */
function fakeMemory(size = 0x13000, /** @type {4 | 8} */ width = 4){
    const bytes = new Uint8Array(size);
    return {
        bytes,
        /** The handlers' guest, over the same bytes. */
        guest: guestOver(bytes, width),
        /** @param {number} address @param {number} length */
        // A copy, like the real memory layer: a fake that hands out a window
        // onto its own bytes invents aliasing bugs rather than finding them.
        readMemory: (address, length)=>bytes.slice(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writeMemory: (address, data)=>bytes.set(data, address),
        /** @param {number} address @param {number} maxLength */
        readCString(address, maxLength){
            let end = address;
            while (end < bytes.length && end - address < maxLength && bytes[end] !== 0)
            {
                end++;
            }
            // As the memory layer answers a string with no terminator in reach.
            if (bytes[end] !== 0)
            {
                throw new Error(`No NUL within ${maxLength} bytes of 0x${address.toString(16)}`);
            }
            return decodeAnsi(bytes.subarray(address, end));
        },
        /** @param {number} address */
        readU32: address=>(bytes[address] | (bytes[address + 1] << 8)
            | (bytes[address + 2] << 16) | (bytes[address + 3] << 24)) >>> 0,
        /** @param {number} address @param {string} text */
        putString(address, text){
            for (let index = 0; index < text.length; index++)
            {
                bytes[address + index] = text.charCodeAt(index) & 0xff;
            }
            bytes[address + text.length] = 0;
            return address;
        },
        /** @param {number} address @param {number[]} values */
        putU32s(address, values){
            values.forEach((value, index)=>{
                const at = address + (index * 4);
                bytes[at] = value & 0xff;
                bytes[at + 1] = (value >>> 8) & 0xff;
                bytes[at + 2] = (value >>> 16) & 0xff;
                bytes[at + 3] = (value >>> 24) & 0xff;
            });
        },
        /** @param {number} address */
        u32(address){
            return (bytes[address] | (bytes[address + 1] << 8)
                | (bytes[address + 2] << 16) | (bytes[address + 3] << 24)) >>> 0;
        },
        /** @param {number} address @param {number} count */
        fill(address, count){
            this.putU32s(address, new Array(count).fill(UNTOUCHED));
        },
    };
}

/** The kernel's handle table, reduced to what a window needs from it. */
function fakeHandles(){
    /** @type {Map<number, { type: string, object: any }>} */
    const entries = new Map();
    let next = 4;
    return {
        entries,
        /** @param {string} type @param {any} object */
        open(type, object){
            const handle = next;
            next += 4;
            entries.set(handle, { type, object });
            return handle;
        },
        /** @param {number} handle */
        close(handle){
            if (!entries.delete(handle))
            {
                throw new Error('Invalid handle');
            }
        },
        /** @param {number} handle */
        typeOf: handle=>entries.get(handle)?.type ?? null,
        /** @param {number} handle @param {string} type */
        resolve(handle, type){
            const entry = entries.get(handle);
            if (!entry || entry.type !== type)
            {
                throw new Error('Invalid handle');
            }
            return entry.object;
        },
    };
}

/** Stands in for the bridge's parked token: identity is all that matters. */
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x102;
const INFINITE = 0xffffffff;
const QS_ALLINPUT = 0x04ff;
const QS_KEY = 0x0001;
const QS_MOUSEBUTTON = 0x0004;
const QS_POSTMESSAGE = 0x0008;
const QS_INPUT = 0x0007;
const QS_SENDMESSAGE = 0x0040;
const ERROR_INVALID_THREAD_ID = 1444;
const ISMEX_NOSEND = 0;
const ISMEX_SEND = 1;
const ISMEX_REPLIED = 8;
const PARKED = Object.freeze({ parked: true });

/**
 * The display a test drives the window manager's painting through: a screen to
 * paint the desktop on, a device context to paint with, and a record of every
 * fill and every showing. `fill` is the draw a program makes (which presents);
 * `fillBackground` is the window manager's own screen background (which does
 * not).
 *
 * @param {{ rect: any, color: number, quiet: boolean }[]} fills
 * @param {any[]} presents  The context each showing was for.
 * @param {any[]} clips  The area each context was cut down to, last one last.
 * @param {any[]} [scrolls]  The screen's pixels moved, by draw.scroll.
 */
function paintedHost(fills, presents, clips, scrolls = []){
    return {
        screen: { width: 640, height: 480, bitsPerPixel: 32 },
        dc: ()=>({ get: ()=>1, background: ()=>1, release: ()=>1 }),
        draw: {
            snapshot: (/** @type {any} */ hdc, /** @type {any} */ rect)=>{
                scrolls.push({ snapshot: rect });
                return { rect };
            },
            paste: (/** @type {any} */ hdc, /** @type {any} */ shot, /** @type {number} */ x,
                /** @type {number} */ y)=>scrolls.push({ paste: [x, y] }),
            drop: (/** @type {any} */ shot)=>scrolls.push({ drop: shot.rect }),
            scroll: (/** @type {any} */ hdc, /** @type {any} */ rect, /** @type {number} */ dx,
                /** @type {number} */ dy, /** @type {any} */ clip)=>
                scrolls.push({ rect, dx, dy, clip }),
            fill: (/** @type {any} */ hdc, /** @type {any} */ rect,
                /** @type {number} */ color)=>fills.push({ rect, color, quiet: false }),
            // The manager's own screen background: painted, not shown.
            fillBackground: (/** @type {any} */ hdc, /** @type {any} */ rect,
                /** @type {number} */ color)=>fills.push({ rect, color, quiet: true }),
            clip: (/** @type {any} */ hdc, /** @type {any} */ rect)=>clips.push(rect),
        },
        present: (/** @type {any} */ dc)=>presents.push(dc),
    };
}

/**
 * @param {Object} [options]
 * @param {boolean} [options.heap] Whether the build has guest memory to put a
 *        CREATESTRUCT in. Without it a window is made and nothing is announced,
 *        which is the degraded path a build with no heap takes.
 * @param {(message: any, thread: any) => any} [options.reply] What a window
 *        procedure answers, so a test can refuse a window or make the answer
 *        arrive late; told the thread the call named, if it named one.
 * @param {(args: number[]) => number} [options.waitForObjects] kernel32's wait, faked.
 * @param {() => number} [options.now] The guest clock, for a wait with a deadline.
 * @param {() => number} [options.timeNow] It, brought up to the host's.
 * @param {(entry: number, args: number[]) => any} [options.hookReply] What a hook
 *        procedure answers.
 * @param {(id: number) => boolean} [options.threadExists] Which thread identifiers
 *        name a thread of this process, for PostThreadMessage.
 * @param {(message: any) => void} [options.trace] Told every message a procedure receives.
 * @param {boolean} [options.paint] Whether the build has a display to paint the
 *        desktop on, so a test can see what is painted and what is shown.
 * @param {{ current: unknown }} [options.caller] Whose call the bridge names, for a
 *        test that moves between threads; THREAD otherwise.
 * @param {() => number} [options.queueNow] The message queue's clock, for a test
 *        that waits for something the queue does later.
 * @param {(region: number) => any} [options.regionBox] gdi32's rectangle of a region.
 * @param {(region: number, rect: any) => boolean} [options.setRegion] gdi32's filling
 *        in of a region the caller owns.
 * @param {(delay: number, fire: () => void) => boolean} [options.later] The system's clock.
 * @param {any[]} [options.scrolls] Where the screen's moved pixels are told, with `paint`.
 * @param {any} [options.directory] The run's window directory, for a test that reads what
 *        the run is told.
 * @param {number} [options.processId] The process this user32 is, beside another on the
 *        same directory.
 * @param {4 | 8} [options.pointerSize] 8: a 64-bit process's user32.
 * @param {(args: number[], thread: number) => any} [options.waitForObjectsOrInput]
 * @param {(thread: number) => void} [options.inputArrived]
 * @param {(listener: (thread: any) => void) => void} [options.onThreadEnd]
 * @param {number} [options.memorySize] The fake memory's size, for a test that makes many windows.
 * @param {(name: string) => ({ versioned: string, major: number } | null)} [options.windowClass]
 *        The activation context's class redirection.
 * @param {number[]} [options.readAt]  Told each address an ANSI string is read at, one past
 *        4 GiB being the same bytes as its low dword.
 * @param {(name: string, handler: any) => number} [options.registerProcedure]
 *        Addresses for host procedures, as the bridge hands them out.
 */
function setup({
    heap = false, reply, waitForObjects, now, hookReply, threadExists, trace, paint = false,
    caller = { current: THREAD }, queueNow, regionBox, setRegion, later, scrolls = [],
    directory = testDirectory(),
    processId, pointerSize, waitForObjectsOrInput, inputArrived, onThreadEnd, memorySize,
    windowClass, registerProcedure, timeNow, readAt,
} = {})
{
    const memory = fakeMemory(memorySize, pointerSize);
    if (readAt)
    {
        const { A } = memory.guest;
        memory.guest.A = { ...A, read: (address, limit)=>{
            readAt.push(address);
            return A.read(address % 2 ** 32, limit);
        } };
    }
    const handles = fakeHandles();
    /** @type {any[]} */
    const dispatched = [];
    /** @type {any[]} */
    const parked = [];
    /** @type {{ entry: number, args: number[], thread: unknown }[]} */
    const called = [];
    /** @type {string[]} */
    const divergences = [];
    /** What a refused call left for GetLastError. @type {number[]} */
    const errors = [];
    /** Resolvers for a waiting call, released a turn at a time by the test. */
    /** @type {(() => void)[]} */
    const idlers = [];
    /** A bump allocator over the fake heap: what is freed matters, not where. */
    let heapNext = HEAP_BASE;
    /** @type {number[]} */
    const released = [];

    /**
     * What the window manager drew on the desktop and when it showed it, for
     * a test that drives the painter. Only collected when `paint` is asked
     * for: a build with no display draws nothing and presents nothing.
     */
    /** @type {{ rect: any, color: number, quiet: boolean }[]} */
    const fills = [];
    /** @type {any[]} */
    const presents = [];
    /** @type {any[]} */
    const clips = [];
    /** What GetKeyState answers for a key, as a test holds it. @type {Map<number, number>} */
    const keys = new Map();
    const queue = createMessageQueue({ ...queueNow ? { now: queueNow } : {},
        currentThread: ()=>caller.current, keyState: key=>keys.get(key) ?? 0 });
    /** Every event SendInput and its spellings handed the input layer. @type {any[]} */
    const inputs = [];

    /** @type {import('./windows.js').WindowService | null} */
    let service = null;
    const fns = createWindowFunctions({
        guest: memory.guest,
        handles,
        queue,
        keyState: key=>keys.get(key) ?? 0,
        windowService: handed=>{
            service = handed;
        },
        trace,
        dispatch: (wndProc, message, thread)=>{
            dispatched.push(thread === undefined
                ? { wndProc, ...message } : { wndProc, ...message, thread });
            return reply ? reply(message, thread) : 0x1234;
        },
        call: (entry, args, thread)=>{
            called.push({ entry, args, thread });
            return hookReply ? hookReply(entry, args) : 0;
        },
        callerThread: ()=>caller.current,
        // What a program puts into the input stream itself, and where the
        // cursor is for it to move from.
        sendInput: event=>inputs.push(event),
        cursor: ()=>({ x: 10, y: 20 }),
        // As the bridge answers: the thread named is the caller for what
        // `fn` runs before it awaits.
        answering: (thread, fn)=>{
            const before = caller.current;
            caller.current = thread;
            try
            {
                return fn();
            }
            finally
            {
                caller.current = before;
            }
        },
        divergence: (api, detail)=>divergences.push(`${api}: ${detail}`),
        threadExists,
        /** @param {number} code */
        setLastError: code=>errors.push(code),
        // The first page is not the guest's to write, as on Windows.
        canWrite: address=>address >= 0x10000,
        park: ()=>{
            parked.push(true);
            return PARKED;
        },
        idle: ()=>new Promise(resolve=>idlers.push(()=>resolve(undefined))),
        waitForObjects,
        waitForObjectsOrInput,
        inputArrived,
        onThreadEnd,
        now, timeNow,
        allocate: heap ? (/** @type {number} */ bytes)=>{
            const at = heapNext;
            heapNext += bytes;
            return at;
        } : undefined,
        release: heap ? (/** @type {number} */ at)=>released.push(at) : undefined,
        regionBox,
        setRegion,
        later,
        directory,
        processId,
        windowClass,
        registerProcedure,
        ...pointerSize ? { pointerSize } : {},
        ...(paint ? paintedHost(fills, presents, clips, scrolls) : {}),
    });

    /** Lets every waiting call look at the queue once more. */
    const tick = async()=>{
        const waiting = idlers.splice(0, idlers.length);
        for (const release of waiting)
        {
            release();
        }
        await Promise.resolve();
    };

    return { memory, handles, queue, keys, fns, dispatched, parked, tick, idlers, released,
        called, divergences, errors, fills, presents, clips, inputs,
        service: /** @type {import('./windows.js').WindowService} */ (
            /** @type {unknown} */ (service)) };
}

/**
 * @param {ReturnType<typeof fakeMemory>} memory
 * @param {{ name?: string, wndProc?: number, classExtra?: number, windowExtra?: number }} [options]
 */
function putClass(memory, options = {}){
    const { name = 'MainWnd', wndProc = WNDPROC, classExtra = 0, windowExtra = 0 } = options;
    memory.putString(CLASS_NAME, name);
    memory.putU32s(CLASS_STRUCT, [
        0x0003,      // style: CS_HREDRAW | CS_VREDRAW
        wndProc,
        classExtra,
        windowExtra,
        HINSTANCE,
        0x11,        // hIcon
        0x22,        // hCursor
        0x33,        // hbrBackground
        0,           // lpszMenuName
        CLASS_NAME,
    ]);
    return CLASS_STRUCT;
}

/**
 * @param {any} fns
 * @param {ReturnType<typeof fakeMemory>} memory
 * @param {{ className?: number, style?: number, parent?: number, menu?: number,
 *   x?: number, y?: number, width?: number, height?: number, instance?: number }} [options]
 */
function createWindow(fns, memory, options = {}){
    const {
        className = CLASS_NAME, style = 0, parent = 0, menu = 0,
        x = 10, y = 20, width = 300, height = 200, instance = HINSTANCE,
    } = options;
    memory.putString(TITLE, 'Main');
    return fns.CreateWindowExA.handler(
        [0, className, TITLE, style, x, y, width, height, parent, menu, instance, 0]);
}

/**
 * A class plus a window of it, which almost every test below needs.
 *
 * @param {Parameters<typeof putClass>[1] & Parameters<typeof createWindow>[2]
 *     & { reply?: (message: any) => any, trace?: (message: any) => void,
 *         paint?: boolean, queueNow?: () => number, heap?: boolean }} [options]
 */
function withWindow(options = {}){
    const { reply, trace, paint, queueNow, heap, ...rest } = options;
    const context = setup({ reply, trace, paint, queueNow, heap });
    putClass(context.memory, rest);
    context.fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(context.fns, context.memory, rest);
    return { ...context, hwnd };
}

// --- window classes ---

test('RegisterClassA answers with an atom, and refuses the same name twice', ()=>{
    const { memory, fns } = setup();
    putClass(memory);

    const atom = fns.RegisterClassA.handler([CLASS_STRUCT]);
    assert.ok(atom >= 0xc000 && atom <= 0xffff, 'a class atom lives in the dynamic atom range');

    assert.equal(fns.RegisterClassA.handler([CLASS_STRUCT]), 0,
        'a second registration of the same name fails rather than replacing the first');
});

test('a class with no name is not a class', ()=>{
    const { memory, fns } = setup();
    putClass(memory);
    memory.putU32s(CLASS_STRUCT + WNDCLASSA.lpszClassName, [0]);

    assert.equal(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
});

test('RegisterClassExA reads the shifted offsets, and checks cbSize', ()=>{
    const { memory, fns } = setup();
    memory.putString(CLASS_NAME, 'ExWnd');
    memory.putU32s(CLASS_STRUCT, [
        WNDCLASSEXA.SIZE,
        0x0003,
        WNDPROC,
        0,           // cbClsExtra
        16,          // cbWndExtra
        HINSTANCE,
        0x11, 0x22, 0x33,
        0,
        CLASS_NAME,
        0x44,        // hIconSm
    ]);

    assert.ok(fns.RegisterClassExA.handler([CLASS_STRUCT]) >= 0xc000);

    // Read it back through the classic structure: if the Ex offsets were wrong,
    // the window procedure would come back as the style or the extra count.
    memory.fill(TEXT_BUFFER, WNDCLASSA.SIZE / 4);
    assert.notEqual(fns.GetClassInfoA.handler([HINSTANCE, CLASS_NAME, TEXT_BUFFER]), 0);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSA.lpfnWndProc), WNDPROC);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSA.cbWndExtra), 16);

    memory.putU32s(CLASS_STRUCT + WNDCLASSEXA.cbSize, [WNDCLASSA.SIZE]);
    memory.putString(CLASS_NAME, 'Other');
    assert.equal(fns.RegisterClassExA.handler([CLASS_STRUCT]), 0,
        'a cbSize that is not this structure means the guest compiled against another one');
});

test('GetClassInfoA fills WNDCLASSA at the documented offsets', ()=>{
    const { memory, fns } = setup();
    putClass(memory, { windowExtra: 8 });
    fns.RegisterClassA.handler([CLASS_STRUCT]);

    memory.fill(TEXT_BUFFER, WNDCLASSA.SIZE / 4);
    assert.notEqual(fns.GetClassInfoA.handler([HINSTANCE, CLASS_NAME, TEXT_BUFFER]), 0);

    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSA.style), 0x0003);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSA.lpfnWndProc), WNDPROC);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSA.cbClsExtra), 0);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSA.cbWndExtra), 8);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSA.hInstance), HINSTANCE);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSA.hCursor), 0x22);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSA.lpszClassName), CLASS_NAME);
});

test('GetClassInfoExA fills the extended structure behind the caller\'s cbSize', ()=>{
    const { memory, fns } = setup();
    putClass(memory, { windowExtra: 8 });
    memory.putU32s(CLASS_STRUCT + WNDCLASSEXA.cbSize, [WNDCLASSEXA.SIZE]);
    memory.putU32s(CLASS_STRUCT + WNDCLASSEXA.hIconSm, [0x44]);
    // The classic fields sit four bytes along in the extended layout.
    memory.putU32s(CLASS_STRUCT + WNDCLASSEXA.style, [0x0003, WNDPROC, 0, 8, HINSTANCE,
        0x11, 0x22, 0x33, 0, CLASS_NAME]);
    assert.notEqual(fns.RegisterClassExA.handler([CLASS_STRUCT]), 0);

    memory.fill(TEXT_BUFFER, WNDCLASSEXA.SIZE / 4);
    memory.putU32s(TEXT_BUFFER + WNDCLASSEXA.cbSize, [WNDCLASSEXA.SIZE]);
    assert.notEqual(fns.GetClassInfoExA.handler([HINSTANCE, CLASS_NAME, TEXT_BUFFER]), 0);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSEXA.cbSize), WNDCLASSEXA.SIZE, 'left alone');
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSEXA.lpfnWndProc), WNDPROC);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSEXA.cbWndExtra), 8);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSEXA.lpszClassName), CLASS_NAME);
    assert.equal(memory.u32(TEXT_BUFFER + WNDCLASSEXA.hIconSm), 0x44);
    assert.equal(fns.GetClassInfoExA.handler([HINSTANCE, CLASS_NAME, 0]), 0);
});

test('a class Windows\' own libraries register is there though no control draws it', ()=>{
    // An engine's window framework registers its subclass of every common
    // control at start-up, asking GetClassInfoEx(NULL, ...) for each; one
    // missing -- the list view, the tooltip -- stopped it there.
    const { memory, fns } = setup();
    for (const name of ['SysListView32', 'tooltips_class32', 'SysHeader32'])
    {
        memory.putString(CLASS_NAME, name);
        memory.fill(TEXT_BUFFER, WNDCLASSEXA.SIZE / 4);
        assert.notEqual(fns.GetClassInfoExA.handler([0, CLASS_NAME, TEXT_BUFFER]), 0, name);
        assert.notEqual(memory.u32(TEXT_BUFFER + WNDCLASSEXA.lpfnWndProc), 0,
            `${name}: a procedure to subclass`);
        assert.notEqual(createWindow(fns, memory, { className: CLASS_NAME }), 0,
            `${name}: a window of it is made`);
    }
});

test('under a context holding Common Controls 6 a class name makes version 6\'s class', ()=>{
    // Wine's comctl32 tests: Button under the manifest is comctl32's own,
    // reported as Button; SysLink is there only in version 6.
    const context = { active: false };
    const VERSIONED = '6.0.2600.2180!';
    // Each host procedure at an address of its own, as the bridge hands them out.
    let stubs = 0x7f000000;
    /** @type {Record<string, string>} */
    const redirected = { button: 'Button', syslink: 'SysLink' };
    const { memory, fns } = setup({ registerProcedure: ()=>(stubs += 16),
        windowClass: (/** @type {string} */ name)=>{
            const own = redirected[name.toLowerCase()];
            return context.active && own ? { versioned: `${VERSIONED}${own}`, major: 6 } : null;
        } });
    /** @param {string} name */
    const procedureOf = name=>{
        memory.putString(CLASS_NAME, name);
        memory.fill(TEXT_BUFFER, WNDCLASSEXA.SIZE / 4);
        assert.notEqual(fns.GetClassInfoExA.handler([0, CLASS_NAME, TEXT_BUFFER]), 0, name);
        return memory.u32(TEXT_BUFFER + WNDCLASSEXA.lpfnWndProc);
    };
    /** @param {string} name */
    const make = name=>{
        memory.putString(CLASS_NAME, name);
        return createWindow(fns, memory, { className: CLASS_NAME });
    };
    /** @param {number} hwnd */
    const nameOf = hwnd=>{
        assert.ok(fns.GetClassNameA.handler([hwnd, TEXT_BUFFER, 64]) > 0);
        return memory.readCString(TEXT_BUFFER, 64);
    };

    const user32 = procedureOf('Button');
    assert.equal(make('SysLink'), 0, 'no SysLink without version 6');

    context.active = true;
    const own = procedureOf('Button');
    assert.notEqual(own, user32, 'version 6\'s Button has a procedure of its own');
    assert.equal(procedureOf(`${VERSIONED}Button`), own,
        'and its versioned name is the same class');
    const button = make('Button');
    assert.equal(nameOf(button), 'Button', 'reported by its plain name');
    assert.equal(fns.GetWindowLongA.handler([button, GWL_WNDPROC]), own);
    const link = make('SysLink');
    assert.notEqual(link, 0);
    assert.equal(nameOf(link), 'SysLink');

    context.active = false;
    assert.equal(procedureOf('Button'), user32, 'the context gone, user32\'s again');
    assert.equal(fns.GetWindowLongA.handler([make(`${VERSIONED}Button`), GWL_WNDPROC]), own,
        'the versioned name still makes version 6\'s');
    assert.equal(make('SysLink'), 0);
});

test('RealGetWindowClass names the built-in class whose procedure made the window', ()=>{
    // Wine's class test (test_RealGetWindowClass): a program's class built
    // on Button's procedure reports Button once that procedure has seen
    // WM_NCCREATE; its own class otherwise, and no room is refused.
    let stubs = 0x7f000000;
    const { memory, fns, errors } = setup({ registerProcedure: ()=>(stubs += 16) });
    memory.putString(CLASS_NAME, 'Button');
    assert.notEqual(fns.GetClassInfoA.handler([0, CLASS_NAME, TEXT_BUFFER]), 0);
    const button = memory.u32(TEXT_BUFFER + 4);
    putClass(memory, { name: 'WineTest Class', wndProc: button });
    assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
    const hwnd = createWindow(fns, memory, { className: CLASS_NAME });
    assert.notEqual(hwnd, 0);
    assert.equal(fns.RealGetWindowClassA.handler([hwnd, TEXT_BUFFER, 64]), 6);
    assert.equal(memory.readCString(TEXT_BUFFER, 64), 'Button');
    assert.equal(fns.GetClassNameA.handler([hwnd, TEXT_BUFFER, 64]), 14);
    assert.equal(memory.readCString(TEXT_BUFFER, 64), 'WineTest Class');
    assert.equal(fns.RealGetWindowClassA.handler([hwnd, TEXT_BUFFER, 0]), 0);
    assert.equal(errors.at(-1), 122, 'ERROR_INSUFFICIENT_BUFFER');

    putClass(memory, { name: 'Own' });
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const own = createWindow(fns, memory, { className: CLASS_NAME });
    assert.equal(fns.RealGetWindowClassA.handler([own, TEXT_BUFFER, 64]), 3);
    assert.equal(memory.readCString(TEXT_BUFFER, 64), 'Own');
});

test('a class\'s atom is its name in the table clipboard formats share, freed with the class', ()=>{
    // Wine's class test (test_actctx_classes' check_atom_name): two
    // registrations of a name have one atom, and the last unregistered
    // frees it.
    const { memory, fns } = setup();
    putClass(memory, { name: 'WineTestClass' });
    const atom = fns.RegisterClassA.handler([CLASS_STRUCT]);
    assert.ok(atom >= 0xc000);
    assert.equal(fns.GetClipboardFormatNameA.handler([atom, TEXT_BUFFER, 64]), 13);
    assert.equal(memory.readCString(TEXT_BUFFER, 64), 'WineTestClass');
    assert.equal(fns.UnregisterClassA.handler([CLASS_NAME, HINSTANCE]), 1);
    assert.equal(fns.GetClipboardFormatNameA.handler([atom, TEXT_BUFFER, 64]), 0, 'freed');
    const message = fns.RegisterWindowMessageA.handler([CLASS_NAME]);
    assert.notEqual(message, atom, 'a freed number is not given again');
});

test('a local class is its module\'s: two modules may each have one of a name', ()=>{
    // Wine's class test (test_instances), as Windows answers it.
    const OTHER = 0x10000000;
    const GCLP_HMODULE = -16;
    const { memory, fns, errors } = setup();
    putClass(memory, { name: '__test__' });
    assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
    assert.equal(fns.RegisterClassA.handler([CLASS_STRUCT]), 0, 'the same module twice');
    assert.equal(errors.at(-1), 1410, 'ERROR_CLASS_ALREADY_EXISTS');
    memory.putU32s(CLASS_STRUCT + 16, [OTHER]);
    assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0, 'another module may');

    /** @param {number} instance */
    const made = instance=>createWindow(fns, memory, { className: CLASS_NAME, instance });
    assert.equal(fns.GetClassLongA.handler([made(OTHER | 0x1234), GCLP_HMODULE]), OTHER,
        'a module is its handle\'s high word');
    assert.equal(fns.GetClassLongA.handler([made(HINSTANCE), GCLP_HMODULE]), HINSTANCE);
    assert.equal(fns.GetClassLongA.handler([made(0), GCLP_HMODULE]), OTHER,
        'none takes the newest');
    assert.equal(fns.UnregisterClassA.handler([CLASS_NAME, OTHER]), 0, 'its windows still stand');
    assert.equal(errors.at(-1), 1412, 'ERROR_CLASS_HAS_WINDOWS');
    assert.equal(fns.GetClassInfoA.handler([0, CLASS_NAME, TEXT_BUFFER]), 0,
        'no module is user32\'s, which has none of them');
    assert.equal(errors.at(-1), 1411, 'ERROR_CLASS_DOES_NOT_EXIST');
});

test('a class registered under a context that names it is its versioned class', ()=>{
    // Wine's class test (test_actctx_classes): registered while the context
    // is active, the class is "4.3.2.1!WineTestClass", found by its base
    // name only while the context holds it, by its versioned name always,
    // and known by the name it was registered by.
    const context = { active: true };
    const { memory, fns } = setup({ windowClass: (/** @type {string} */ name)=>(context.active
        && name.toLowerCase() === 'winetestclass'
        ? { versioned: '4.3.2.1!WineTestClass', major: 4 } : null) });
    putClass(memory, { name: 'WineTestClass' });
    const atom = fns.RegisterClassA.handler([CLASS_STRUCT]);
    assert.notEqual(atom, 0);
    assert.equal(fns.GetClassInfoA.handler([HINSTANCE, CLASS_NAME, TEXT_BUFFER]), atom);
    const hwnd = createWindow(fns, memory, { className: CLASS_NAME });
    assert.equal(fns.GetClassNameA.handler([hwnd, TEXT_BUFFER, 64]), 13);
    assert.equal(memory.readCString(TEXT_BUFFER, 64), 'WineTestClass');
    fns.DestroyWindow.handler([hwnd]);

    context.active = false;
    assert.equal(fns.GetClassInfoA.handler([HINSTANCE, CLASS_NAME, TEXT_BUFFER]), 0,
        'the base name finds nothing without the context');
    assert.equal(fns.GetClassInfoA.handler([HINSTANCE, atom, TEXT_BUFFER]), 0, 'nor its atom');
    memory.putString(CLASS_NAME, '4.3.2.1!WineTestClass');
    assert.equal(fns.GetClassInfoA.handler([HINSTANCE, CLASS_NAME, TEXT_BUFFER]), atom,
        'the versioned name does');
    assert.equal(fns.UnregisterClassA.handler([CLASS_NAME, HINSTANCE]), 1);
});

test('a program\'s class registered by a versioned name is found by it', ()=>{
    // Wine's user32 class test (test_actctx_classes): a manifest's own
    // window class, registered by its versioned name outside the context.
    const { memory, fns } = setup();
    putClass(memory, { name: '1.2.3.4!wndClass' });
    assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
    assert.notEqual(fns.GetClassInfoA.handler([HINSTANCE, CLASS_NAME, TEXT_BUFFER]), 0);
    assert.equal(memory.u32(TEXT_BUFFER + 4), WNDPROC);
    assert.notEqual(createWindow(fns, memory, { className: CLASS_NAME }), 0);
});

test('GetClassInfoA on a class nobody registered writes nothing', ()=>{
    const { memory, fns } = setup();
    memory.putString(CLASS_NAME, 'Absent');
    memory.fill(TEXT_BUFFER, WNDCLASSA.SIZE / 4);

    assert.equal(fns.GetClassInfoA.handler([HINSTANCE, CLASS_NAME, TEXT_BUFFER]), 0);
    assert.equal(memory.u32(TEXT_BUFFER), UNTOUCHED,
        'a failed call leaves the guest buffer alone');
});

test('a class is also known by the atom registration returned', ()=>{
    const { memory, fns } = setup();
    putClass(memory);
    const atom = fns.RegisterClassA.handler([CLASS_STRUCT]);

    // Programs pass the atom straight back where a name is declared.
    const hwnd = createWindow(fns, memory, { className: atom });
    assert.ok(hwnd > 0);
    assert.equal(fns.GetClassInfoA.handler([HINSTANCE, atom, TEXT_BUFFER]), atom,
        'GetClassInfo answers the class atom');
});

test('UnregisterClassA waits until the last window of the class is gone', ()=>{
    const { fns, hwnd, memory } = withWindow();

    assert.equal(fns.UnregisterClassA.handler([CLASS_NAME, HINSTANCE]), 0,
        'a class still in use cannot be taken away from the windows using it');

    fns.DestroyWindow.handler([hwnd]);
    assert.equal(fns.UnregisterClassA.handler([CLASS_NAME, HINSTANCE]), 1);
    assert.equal(fns.UnregisterClassA.handler([CLASS_NAME, HINSTANCE]), 0,
        'and it only unregisters once');

    assert.equal(createWindow(fns, memory), 0, 'the name means nothing afterwards');
});

// --- windows ---

test('a window of a class that was never registered is not created', ()=>{
    const { memory, fns, handles } = setup();
    memory.putString(CLASS_NAME, 'Missing');

    assert.equal(createWindow(fns, memory), 0, 'CreateWindowExA reports failure with NULL');
    assert.equal(handles.entries.size, 0, 'and no handle was spent on it');
});

test('an HWND is the run\'s, a number no kernel handle is', ()=>{
    const { hwnd, handles } = withWindow();

    assert.ok(hwnd > 0);
    assert.equal(hwnd % 4, 2, 'kernel handles are multiples of four');
    assert.equal(handles.entries.has(hwnd), false, 'no kernel handle was spent on it');
});

test('CW_USEDEFAULT is replaced by a real position and size', ()=>{
    const { fns, memory } = withWindow({});
    const hwnd = createWindow(fns, memory, {
        x: CW_USEDEFAULT, y: CW_USEDEFAULT, width: CW_USEDEFAULT, height: CW_USEDEFAULT,
    });

    fns.GetWindowRect.handler([hwnd, RECT_BUFFER]);
    const width = memory.u32(RECT_BUFFER + RECT.right) - memory.u32(RECT_BUFFER + RECT.left);
    const height = memory.u32(RECT_BUFFER + RECT.bottom) - memory.u32(RECT_BUFFER + RECT.top);
    assert.ok(width > 0 && height > 0, 'a window the system placed still has an extent');
});

test('CW_USEDEFAULT for x ignores y, and for the width ignores the height', ()=>{
    // CreateWindow(..., CW_USEDEFAULT, 0, CW_USEDEFAULT, 0, ...): the tutorial
    // skeleton. Taken at its word the window was zero pixels tall, and a
    // setup centring its dialog over it put the dialog above the screen.
    const { fns, memory } = withWindow({});
    const hwnd = createWindow(fns, memory, { x: CW_USEDEFAULT, y: 0, width: CW_USEDEFAULT,
        height: 0 });
    fns.GetWindowRect.handler([hwnd, RECT_BUFFER]);
    const width = memory.u32(RECT_BUFFER + RECT.right) - memory.u32(RECT_BUFFER + RECT.left);
    const height = memory.u32(RECT_BUFFER + RECT.bottom) - memory.u32(RECT_BUFFER + RECT.top);
    assert.ok(width > 0 && height > 0, `${width}x${height}`);

    const placed = createWindow(fns, memory, { x: 10, y: 20, width: 100, height: 0 });
    fns.GetWindowRect.handler([placed, RECT_BUFFER]);
    assert.equal(memory.u32(RECT_BUFFER + RECT.bottom) - memory.u32(RECT_BUFFER + RECT.top), 0,
        'a size given is the size made, zero included');
});

test('the two rectangles differ in origin, not in extent', ()=>{
    // A popup, which has no frame: an overlapped window always has a caption.
    const { fns, memory, hwnd } = withWindow({ style: 0x80000000 });

    memory.fill(RECT_BUFFER, RECT.SIZE / 4);
    assert.equal(fns.GetWindowRect.handler([hwnd, RECT_BUFFER]), 1);
    assert.equal(memory.u32(RECT_BUFFER + RECT.left), 10);
    assert.equal(memory.u32(RECT_BUFFER + RECT.top), 20);
    assert.equal(memory.u32(RECT_BUFFER + RECT.right), 310);
    assert.equal(memory.u32(RECT_BUFFER + RECT.bottom), 220);

    assert.equal(fns.GetClientRect.handler([hwnd, RECT_BUFFER]), 1);
    assert.equal(memory.u32(RECT_BUFFER + RECT.left), 0,
        'a client rectangle starts at its own origin');
    assert.equal(memory.u32(RECT_BUFFER + RECT.top), 0);
    assert.equal(memory.u32(RECT_BUFFER + RECT.right), 300);
    assert.equal(memory.u32(RECT_BUFFER + RECT.bottom), 200);
});

test('a rectangle of a window that is gone is not written', ()=>{
    const { fns, memory, hwnd } = withWindow();
    fns.DestroyWindow.handler([hwnd]);

    memory.fill(RECT_BUFFER, RECT.SIZE / 4);
    assert.equal(fns.GetClientRect.handler([hwnd, RECT_BUFFER]), 0);
    assert.equal(memory.u32(RECT_BUFFER), UNTOUCHED);
});

test('every message a procedure receives is told to the trace, whoever sent it', ()=>{
    /** @type {any[]} */
    const told = [];
    const { fns, hwnd } = withWindow({ trace: message=>told.push(message) });
    const before = told.length;
    fns.SendMessageA.handler([hwnd, 0x0401, 7, 9]);
    assert.deepEqual(told.slice(before).map(m=>[m.hwnd, m.message, m.wParam, m.lParam]),
        [[hwnd, 0x0401, 7, 9]]);
});

test('placing a window as the system would moves it and tells the program', ()=>{
    // What a fullscreen device does to the window it presents into. The
    // program re-reads its rectangle on WM_SIZE and clips its cursor to it, so
    // both messages have to arrive, packed the way DefWindowProc packs them.
    // A captioned window, so that the frame it would have is visible in
    // the numbers: placed to a mode, it has none.
    const WS_CAPTION = 0x00c00000;
    const { fns, memory, hwnd, queue, service } = withWindow({ style: WS_CAPTION });
    fns.GetClientRect.handler([hwnd, RECT_BUFFER]);
    assert.equal(memory.u32(RECT_BUFFER + RECT.bottom), 200 - 19 - 2 * 3,
        'framed before placing: a caption and a dialog frame');

    assert.equal(service.place(hwnd, 0, 0, 1024, 768), true);

    fns.GetWindowRect.handler([hwnd, RECT_BUFFER]);
    assert.equal(memory.u32(RECT_BUFFER + RECT.right), 1024);
    assert.equal(memory.u32(RECT_BUFFER + RECT.bottom), 768);
    fns.GetClientRect.handler([hwnd, RECT_BUFFER]);
    assert.equal(memory.u32(RECT_BUFFER + RECT.right), 1024, 'the whole mode is client area');
    assert.equal(memory.u32(RECT_BUFFER + RECT.bottom), 768);

    /** @type {any[]} */
    const told = [];
    for (;;)
    {
        const message = queue.peek({ hwnd: null, first: 0, last: 0, remove: true });
        if (!message)
        {
            break;
        }
        told.push(message);
    }
    const move = told.find(message=>message.message === 0x0003);
    const size = told.find(message=>message.message === 0x0005);
    assert.ok(move && size, 'a move and a size are posted');
    assert.equal(size.lParam >>> 0, (768 << 16 | 1024) >>> 0,
        'the client size, height above width');
    assert.equal(size.wParam, 0, 'SIZE_RESTORED: neither minimised nor maximised');
    assert.equal(told.indexOf(move) < told.indexOf(size), true, 'the move before the size');

    assert.equal(service.place(0x9999, 0, 0, 1, 1), false,
        'a window that is not there is not placed');
    assert.deepEqual(service.list().map(entry=>[entry.width, entry.height]), [[1024, 768]]);
    assert.equal(service.list()[0].style.startsWith('0x'), true, 'with its styles, in hex');
    assert.equal(Number(service.list()[0].exStyle), 0x100, 'WS_EX_WINDOWEDGE, as a caption has');

    // Placed again where it already is -- what a device reset does -- nothing
    // is said: a program that resets its device on WM_SIZE would otherwise
    // reset it for ever.
    assert.equal(service.place(hwnd, 0, 0, 1024, 768), true);
    assert.equal(queue.peek({ hwnd: null, first: 0, last: 0, remove: true }), null,
        'the same place is no move and no size');
    assert.equal(service.place(hwnd, 0, 0, 800, 600), true);
    const again = queue.peek({ hwnd: null, first: 0, last: 0, remove: true });
    assert.equal(again?.message, 0x0005, 'a new size is a size alone');
    assert.equal(queue.peek({ hwnd: null, first: 0, last: 0, remove: true }), null);

    // Announced, the same place is still a size: what a mode switch says to
    // the window it lands in, once the device that switched exists.
    assert.equal(service.place(hwnd, 0, 0, 800, 600, { announce: true }), true);
    const said = queue.peek({ hwnd: null, first: 0, last: 0, remove: true });
    assert.equal(said?.message, 0x0005);
    assert.equal(said?.lParam >>> 0, (600 << 16 | 800) >>> 0);
    assert.equal(queue.peek({ hwnd: null, first: 0, last: 0, remove: true }), null);
});

test('the service measures a client area where it is on the screen, as ClientToScreen does', ()=>{
    // Read from outside this layer by whoever places a picture in a window it
    // did not draw -- a film in the window a program named its owner -- so
    // the origin is the screen's, a child's inside its parent's frame.
    const WS_CAPTION = 0x00c00000;
    const { fns, memory, hwnd, service } = withWindow({ style: WS_CAPTION });
    const child = createWindow(fns, memory,
        { style: WS_CHILD, parent: hwnd, x: 7, y: 9, width: 50, height: 40 });
    for (const window of [hwnd, child])
    {
        memory.putU32s(TEXT_BUFFER, [0, 0]);
        fns.ClientToScreen.handler([window, TEXT_BUFFER]);
        fns.GetClientRect.handler([window, RECT_BUFFER]);
        assert.deepEqual(service.clientRect(window), {
            left: memory.u32(TEXT_BUFFER),
            top: memory.u32(TEXT_BUFFER + 4),
            right: memory.u32(TEXT_BUFFER) + memory.u32(RECT_BUFFER + RECT.right),
            bottom: memory.u32(TEXT_BUFFER + 4) + memory.u32(RECT_BUFFER + RECT.bottom),
        });
    }
    const outer = /** @type {any} */ (service.clientRect(hwnd));
    assert.deepEqual([service.clientRect(child)?.left, service.clientRect(child)?.top],
        [outer.left + 7, outer.top + 9], 'the child is placed inside its parent\'s client area');
    assert.equal(service.clientRect(0x9999), null);
});

test('the service says a window is shown only when it and every ancestor is', ()=>{
    // What decides whether a Direct3D present into the window is shown.
    const { fns, memory, hwnd, service } = withWindow({ style: WS_VISIBLE });
    const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd });
    assert.deepEqual([service.shownWindow(hwnd), service.shownWindow(child)], [true, true]);
    fns.ShowWindow.handler([hwnd, SW_HIDE]);
    assert.deepEqual([service.shownWindow(hwnd), service.shownWindow(child)], [false, false],
        'a shown child of a hidden window is not seen');
    assert.equal(service.windowExists(child), true);
    fns.DestroyWindow.handler([child]);
    assert.equal(service.windowExists(child), false);
    assert.equal(service.windowExists(hwnd), true);
    assert.equal(service.shownWindow(0x9999), false, 'nor is a window that is not there');
});

test('MoveWindow changes both rectangles', ()=>{
    const { fns, memory, hwnd } = withWindow({ style: 0x80000000 });

    assert.equal(fns.MoveWindow.handler([hwnd, 50, 60, 120, 90, 1]), 1);

    fns.GetWindowRect.handler([hwnd, RECT_BUFFER]);
    assert.equal(memory.u32(RECT_BUFFER + RECT.left), 50);
    assert.equal(memory.u32(RECT_BUFFER + RECT.bottom), 150);

    fns.GetClientRect.handler([hwnd, RECT_BUFFER]);
    assert.equal(memory.u32(RECT_BUFFER + RECT.right), 120);
});

test('DefWindowProc carries out the window menu\'s minimise, maximise and restore', ()=>{
    // Wine's d3d9 test_wndproc sends them to its window and expects the
    // placement messages ShowWindow makes.
    const { fns, hwnd } = withWindow();
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    const WM_SYSCOMMAND = 0x0112;
    assert.equal(fns.DefWindowProcA.handler([hwnd, WM_SYSCOMMAND, 0xf020, 0]), 0);
    assert.equal(fns.IsIconic.handler([hwnd]), 1, 'SC_MINIMIZE');
    assert.equal(fns.DefWindowProcA.handler([hwnd, WM_SYSCOMMAND, 0xf120, 0]), 0);
    assert.equal(fns.IsIconic.handler([hwnd]), 0, 'SC_RESTORE');
    assert.equal(fns.DefWindowProcA.handler([hwnd, WM_SYSCOMMAND, 0xf030, 0]), 0);
    assert.equal(fns.IsZoomed.handler([hwnd]), 1, 'SC_MAXIMIZE');
    assert.equal(fns.DefWindowProcA.handler([hwnd, WM_SYSCOMMAND, 0xf122, 0]), 0,
        'the low four bits are the system\'s');
    assert.equal(fns.IsZoomed.handler([hwnd]), 0);
});

test('CloseWindow minimises rather than closing, and a restore restores', ()=>{
    const SW_RESTORE = 9;
    const { fns, hwnd } = withWindow();
    fns.ShowWindow.handler([hwnd, SW_SHOW]);

    assert.equal(fns.CloseWindow.handler([hwnd]), 1);
    assert.equal(fns.IsWindow.handler([hwnd]), 1, 'the window is still there');
    assert.equal(fns.IsIconic.handler([hwnd]), 1, 'minimised');
    assert.equal(fns.ShowWindow.handler([hwnd, SW_SHOW]), 1);
    assert.equal(fns.IsIconic.handler([hwnd]), 1,
        'SW_SHOW on a window shown leaves it as it is (msg.c test_ShowWindow)');
    assert.equal(fns.ShowWindow.handler([hwnd, SW_RESTORE]), 1);
    assert.equal(fns.IsIconic.handler([hwnd]), 0, 'and a restore restores it');
    assert.equal(fns.CloseWindow.handler([0x9999]), 0, 'no window, nothing to minimise');
});

test('SW_SHOWMAXIMIZED covers the screen with the frame beyond it, as WM_GETMINMAXINFO '
    + 'proposes, and a restore puts the window back', ()=>{
    const SIZE_MAXIMIZED = 2;
    const SW_SHOWMAXIMIZED = 3;
    const SW_RESTORE = 9;
    const PLACEMENT = 0x11200;
    /** @type {any} */
    let table = null;
    /** @type {number[][]} */
    const proposals = [];
    /** @type {number[]} */
    const sizes = [];
    /** What the procedure answers WM_GETMINMAXINFO with, if anything. @type {number[] | null} */
    let answer = null;
    const context = setup({ heap: true, reply: message=>{
        if (message.message === WM_GETMINMAXINFO)
        {
            proposals.push([2, 3, 4, 5].map(at=>context.memory.u32(message.lParam + at * 4) | 0));
            if (answer)
            {
                context.memory.putU32s(message.lParam + 8, answer);
            }
            return 0;
        }
        if (message.message === WM_SIZE)
        {
            sizes.push(message.wParam);
        }
        return table.DefWindowProcA.handler([message.hwnd, message.message, message.wParam,
            message.lParam]);
    } });
    const { fns, memory } = context;
    table = fns;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    // A popup with a sizing frame, three pixels a side, on the 640x480 screen.
    const hwnd = createWindow(fns, memory, { style: 0x80040000 });
    /** @param {'GetWindowRect' | 'GetClientRect'} which */
    const rectOf = which=>{
        fns[which].handler([hwnd, RECT_BUFFER]);
        return [0, 4, 8, 12].map(at=>memory.u32(RECT_BUFFER + at) | 0);
    };

    assert.equal(fns.ShowWindow.handler([hwnd, SW_SHOWMAXIMIZED]), 0);
    assert.deepEqual(proposals, [[646, 486, -3, -3], [646, 486, -3, -3]],
        'the procedure is offered the screen and the sizing edges beyond it, when the window'
            + ' is made (it has a sizing frame) and when it is maximised');
    assert.deepEqual(rectOf('GetWindowRect'), [-3, -3, 643, 483]);
    assert.deepEqual(rectOf('GetClientRect'), [0, 0, 640, 480], 'the client area is the screen');
    assert.equal(fns.IsZoomed.handler([hwnd]), 1);
    assert.ok(sizes.includes(SIZE_MAXIMIZED), 'WM_SIZE says it was maximised');
    fns.GetWindowPlacement.handler([hwnd, PLACEMENT]);
    assert.equal(memory.u32(PLACEMENT + 8), SW_SHOWMAXIMIZED);
    assert.deepEqual([7, 8, 9, 10].map(at=>memory.u32(PLACEMENT + at * 4) | 0),
        [10, 20, 310, 220], 'the normal place is where it was');

    assert.equal(fns.ShowWindow.handler([hwnd, SW_SHOWMAXIMIZED]), 1);
    assert.equal(proposals.length, 2, 'maximised already, nothing more is asked');

    fns.ShowWindow.handler([hwnd, SW_RESTORE]);
    assert.deepEqual(rectOf('GetWindowRect'), [10, 20, 310, 220], 'restored to where it was');
    assert.equal(fns.IsZoomed.handler([hwnd]), 0);

    answer = [400, 300, 5, 6];
    fns.ShowWindow.handler([hwnd, SW_SHOWMAXIMIZED]);
    assert.deepEqual(rectOf('GetWindowRect'), [5, 6, 405, 306],
        'where the procedure said instead');
});

test('a scroll bar\'s thumb held and moved has what each SB_THUMBTRACK scrolled painted before '
    + 'it is let go', async()=>{
    // A licence's text scrolled only once the thumb was let go: the window
    // was told each position, and its paints waited for the loop the thumb
    // was holding.
    const WM_VSCROLL = 0x0115;
    const WM_MOUSEMOVE = 0x0200;
    const WM_LBUTTONUP = 0x0202;
    const WS_POPUP = 0x80000000;
    const WS_VSCROLL = 0x00200000;
    const SB_THUMBTRACK = 5;
    /** @type {any} */
    let table = null;
    const context = setup({ heap: true, reply: message=>{
        if (message.message === WM_VSCROLL && (message.wParam & 0xffff) === SB_THUMBTRACK)
        {
            // The program scrolls its picture: all of it is to paint.
            table.InvalidateRect.handler([message.hwnd, 0, 0]);
            return 0;
        }
        return table.DefWindowProcA.handler([message.hwnd, message.message, message.wParam,
            message.lParam]);
    } });
    const { fns, memory, queue, dispatched } = context;
    table = fns;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    // At 10,20, 300 by 200, its bar the right sixteen columns; the thumb is
    // sixteen rows under the arrow at the top.
    const hwnd = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE | WS_VSCROLL });
    fns.SetScrollRange.handler([hwnd, 1, 0, 100, 0]);
    const drain = async()=>{
        while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
        {
            await fns.DispatchMessageA.handler([MSG_BUFFER]);
        }
    };
    await drain();
    dispatched.length = 0;
    queue.post({ hwnd: 0, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0, time: 0,
        x: 10 + 300 - 8, y: 20 + 20 });
    // What the pointer does while the window holds the mouse, at 100,60 of its client area:
    // the mouse's own, so taken after the press.
    for (const message of [WM_MOUSEMOVE, WM_LBUTTONUP])
    {
        queue.post({ hwnd, message, wParam: 0, lParam: (60 << 16 | 100) >>> 0, time: 0,
            x: 110, y: 80 });
    }
    await drain();
    const seen = dispatched.filter(one=>one.hwnd === hwnd
        && (one.message === WM_VSCROLL || one.message === WM_PAINT))
        .map(one=>(one.message === WM_PAINT ? 'paint' : one.wParam & 0xffff));
    assert.deepEqual(seen, [SB_THUMBTRACK, 'paint', 4, 8],
        'SB_THUMBTRACK, its paint, then SB_THUMBPOSITION and SB_ENDSCROLL');
});

test('ShowWindow answers with the visibility it found, not the one it set', ()=>{
    const { fns, hwnd } = withWindow();

    assert.equal(fns.ShowWindow.handler([hwnd, SW_SHOW]), 0, 'it was created hidden');
    assert.equal(fns.ShowWindow.handler([hwnd, SW_SHOW]), 1, 'now it was already visible');
    assert.equal(fns.ShowWindow.handler([hwnd, SW_HIDE]), 1);
    assert.equal(fns.ShowWindow.handler([hwnd, SW_SHOW]), 0);
    assert.equal(fns.ShowWindow.handler([0x9999, SW_SHOW]), 0, 'no window, nothing to report');
});

test('ShowWindowAsync on the caller\'s own window is ShowWindow, answer included', ()=>{
    const { fns, hwnd } = withWindow();

    assert.equal(argBytesOf(fns.ShowWindowAsync), 8);
    assert.equal(fns.ShowWindowAsync.handler([hwnd, SW_SHOW]), 0, 'it was created hidden');
    assert.equal(fns.IsWindowVisible.handler([hwnd]), 1, 'and is shown at once');
    assert.equal(fns.ShowWindowAsync.handler([hwnd, SW_HIDE]), 1);
    assert.equal(fns.ShowWindowAsync.handler([0x9999, SW_SHOW]), 0, 'no window');
});

test('a top-level window\'s menu bar comes out of its client area, as AdjustWindowRect adds it',
    ()=>{
        // user32's window tests: the client rectangle mapped to the screen
        // and grown by AdjustWindowRectEx -- with a menu when the window is
        // not a child and GetMenu names one -- is the window rectangle.
        const WS_OVERLAPPEDWINDOW = 0x00cf0000;
        const WS_POPUP = 0x80000000;
        const HTMENU = 5;
        const WM_NCHITTEST = 0x0084;
        const { fns, memory, dispatched } = withWindow();
        const menu = fns.CreateMenu.handler();
        memory.putU32s(RECT_BUFFER, [0, 0, 640, 480]);
        fns.AdjustWindowRect.handler([RECT_BUFFER, WS_OVERLAPPEDWINDOW, 1]);
        const [left, top, right, bottom] = [0, 4, 8, 12]
            .map(at=>memory.u32(RECT_BUFFER + at) | 0);
        const hwnd = createWindow(fns, memory, { style: WS_OVERLAPPEDWINDOW | WS_VISIBLE, menu,
            x: 0, y: 0, width: right - left, height: bottom - top });
        assert.equal(fns.GetMenu.handler([hwnd]), menu);
        /** @returns {number[]} */
        const client = ()=>{
            fns.GetClientRect.handler([hwnd, RECT_BUFFER]);
            return [memory.u32(RECT_BUFFER + RECT.right), memory.u32(RECT_BUFFER + RECT.bottom)];
        };
        assert.deepEqual(client(), [640, 480], 'the client area asked for');
        const frame = -left;
        const inMenu = ((frame + 19 + 5) << 16 | 100) >>> 0;
        assert.equal(fns.DefWindowProcA.handler([hwnd, WM_NCHITTEST, 0, inMenu]), HTMENU,
            'the bar is the menu\'s part of the frame');

        dispatched.length = 0;
        assert.equal(fns.SetMenu.handler([hwnd, 0]), 1);
        assert.deepEqual(client(), [640, 499], 'a window whose menu goes gets the bar back');
        assert.deepEqual(dispatched.filter(m=>m.message === WM_SIZE).map(m=>m.lParam),
            [(499 << 16 | 640) >>> 0], 'and is told its new size');

        const owned = createWindow(fns, memory, { style: WS_POPUP, parent: hwnd, menu });
        assert.equal(fns.GetMenu.handler([owned]), menu,
            'an owned window is not a child, and its hMenu is a menu');
    });

test('DestroyWindow destroys the menu of a window that is not a child', ()=>{
    // user32's window tests: a popup made with a menu, destroyed, leaves
    // IsMenu failing with ERROR_INVALID_MENU_HANDLE -- WS_CHILD | WS_POPUP
    // included, whose hMenu is a menu as a popup's is. A child's hMenu is
    // its id, and nothing of it is destroyed.
    const WS_POPUP = 0x80000000;
    const ERROR_INVALID_MENU_HANDLE = 1401;
    const { fns, memory, errors } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const desktop = fns.GetDesktopWindow.handler();
    for (const style of [WS_POPUP, WS_CHILD | WS_POPUP])
    {
        const menu = fns.CreateMenu.handler();
        const hwnd = createWindow(fns, memory, { style, parent: desktop, menu });
        assert.equal(fns.GetMenu.handler([hwnd]), menu, `0x${style.toString(16)}`);
        assert.equal(fns.DestroyWindow.handler([hwnd]), 1);
        errors.length = 0;
        assert.equal(fns.IsMenu.handler([menu]), 0, 'destroyed with the window');
        assert.deepEqual(errors, [ERROR_INVALID_MENU_HANDLE]);
    }
    const kept = fns.CreateMenu.handler();
    const parent = createWindow(fns, memory, { style: WS_POPUP });
    const child = createWindow(fns, memory, { style: WS_CHILD, parent, menu: kept });
    fns.DestroyWindow.handler([child]);
    assert.equal(fns.IsMenu.handler([kept]), 1, 'a child\'s hMenu is an id, not its menu');
});

test('SW_SHOWNA tells a visible window it is shown, where SW_SHOW tells it nothing', ()=>{
    // user32's message tests: WmSHOWNATopVisible is WM_SHOWWINDOW(1) for a
    // top-level window that was already visible, with no activation.
    const SW_SHOWNA = 8;
    const { fns, hwnd, dispatched } = withWindow();
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    dispatched.length = 0;

    assert.equal(fns.ShowWindow.handler([hwnd, SW_SHOW]), 1);
    assert.deepEqual(dispatched, [], 'nothing changed, so nothing is said');
    assert.equal(fns.ShowWindow.handler([hwnd, SW_SHOWNA]), 1, 'it was visible');
    assert.deepEqual(dispatched.map(({ message, wParam, lParam })=>[message, wParam, lParam]),
        [[WM_SHOWWINDOW, 1, 0]]);
});

test('WS_VISIBLE at creation shows in the style and in ShowWindow', ()=>{
    const { fns, memory } = withWindow();
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });

    assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) & WS_VISIBLE, WS_VISIBLE);
    assert.equal(fns.ShowWindow.handler([hwnd, SW_HIDE]), 1);
    assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) & WS_VISIBLE, 0,
        'hiding a window clears the style bit that says it is visible');
});

test('IsWindow tells a destroyed window from a live one, and both from junk', ()=>{
    const { fns, hwnd } = withWindow();

    assert.equal(fns.IsWindow.handler([hwnd]), 1);
    assert.equal(fns.IsWindow.handler([0x9999]), 0);
    assert.equal(fns.DestroyWindow.handler([hwnd]), 1);
    assert.equal(fns.IsWindow.handler([hwnd]), 0);
    assert.equal(fns.DestroyWindow.handler([hwnd]), 0, 'destroying twice fails the second time');
});

test('destroying a parent destroys the children it owned', ()=>{
    const { fns, memory, hwnd } = withWindow();
    const child = createWindow(fns, memory, { style: WS_CHILD, parent: hwnd });

    assert.equal(fns.GetWindowLongA.handler([child, GWL_HWNDPARENT]), hwnd);
    fns.DestroyWindow.handler([hwnd]);

    assert.equal(fns.IsWindow.handler([child]), 0,
        'a child outliving its parent is a handle nobody can ever close');
});

test('window text is set, read back, and truncated to the buffer offered', ()=>{
    // SetWindowText is WM_SETTEXT sent to the window, so the text lands
    // through the procedure -- which here, as in most programs, leaves it to
    // the default one.
    const { fns, memory, hwnd, dispatched } = withWindow({
        reply: (/** @type {any} */ message)=>fns.DefWindowProcA.handler(
            [message.hwnd, message.message, message.wParam, message.lParam]),
    });
    memory.putString(TITLE, 'A Window Title');

    assert.equal(fns.SetWindowTextA.handler([hwnd, TITLE]), 1);
    assert.equal(dispatched.at(-1).message, 0x000c, 'WM_SETTEXT reached the procedure');

    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 64]), 14,
        'the count excludes the terminator');
    assert.equal(memory.readCString(TEXT_BUFFER, 64), 'A Window Title');

    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 5]), 4,
        'four characters and a terminator is all that fits in five bytes');
    assert.equal(memory.readCString(TEXT_BUFFER, 64), 'A Wi');

    memory.fill(TEXT_BUFFER, 1);
    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 0]), 0);
    assert.equal(memory.u32(TEXT_BUFFER), UNTOUCHED,
        'there is no room even for a terminator, so nothing is written');
});

test('window text in the upper half of the ANSI page reads back as the bytes it was set as', ()=>{
    // A window keeps its text as the ANSI page reads it, where 0x80 is the
    // euro sign, 0x99 the trade mark and 0x97 an em dash rather than control
    // characters; GetWindowTextA writes it back in that page, so a caption a
    // program set is the caption it reads.
    const { fns, memory, hwnd } = withWindow({
        reply: (/** @type {any} */ message)=>fns.DefWindowProcA.handler(
            [message.hwnd, message.message, message.wParam, message.lParam]),
    });
    const set = [0x80, 0x20, 0x99, 0x97, 0xe9, 0x8d];
    memory.bytes.set([...set, 0], TITLE);

    assert.equal(fns.SetWindowTextA.handler([hwnd, TITLE]), 1);
    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 64]), set.length);
    assert.deepEqual([...memory.bytes.subarray(TEXT_BUFFER, TEXT_BUFFER + set.length + 1)],
        [...set, 0]);
});

test('SetWindowLongA answers with the value it replaced', ()=>{
    const { fns, hwnd } = withWindow();

    assert.equal(fns.SetWindowLongA.handler([hwnd, GWL_USERDATA, 0xdeadbeef]), 0);
    assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_USERDATA]), 0xdeadbeef);
    assert.equal(fns.SetWindowLongA.handler([hwnd, GWL_USERDATA, 1]), 0xdeadbeef,
        'code that restores what it changed needs the old value back');
});

test('SetWindowLong of a style asks WM_STYLECHANGING, which may change it, then tells'
    + ' WM_STYLECHANGED', ()=>{
    // MSDN, WM_STYLECHANGING: sent when SetWindowLong is about to change
    // a style, with a STYLESTRUCT whose styleNew the window may change;
    // WM_STYLECHANGED after, with the old and the new.
    const [WM_STYLECHANGING, WM_STYLECHANGED, GWL_EXSTYLE] = [0x7c, 0x7d, -20];
    const WS_BORDER = 0x00800000;
    /** @type {{ message: number, wParam: number, old: number, asked: number }[]} */
    const seen = [];
    const { fns, memory, hwnd, released } = withWindow({
        heap: true,
        reply: (/** @type {any} */ message)=>{
            if (message.message === WM_STYLECHANGING || message.message === WM_STYLECHANGED)
            {
                seen.push({ message: message.message, wParam: message.wParam,
                    old: memory.u32(message.lParam), asked: memory.u32(message.lParam + 4) });
                if (message.message === WM_STYLECHANGING && message.wParam === GWL_STYLE >>> 0)
                {
                    // The procedure takes the border off whatever it is given.
                    memory.putU32s(message.lParam + 4,
                        [(memory.u32(message.lParam + 4) & ~WS_BORDER) >>> 0]);
                }
                return 0;
            }
            // WM_NCCREATE answered nonzero, so the window is made.
            return 1;
        },
    });
    const before = fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) >>> 0;

    assert.equal(fns.SetWindowLongA.handler([hwnd, GWL_STYLE, before | WS_BORDER | 0x4]) >>> 0,
        before, 'answers the style it replaced');
    const after = fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) >>> 0;
    assert.equal(after, ((before | 0x4) & ~WS_BORDER) >>> 0,
        'what WM_STYLECHANGING left is what it gets');
    assert.deepEqual(seen, [
        { message: WM_STYLECHANGING, wParam: GWL_STYLE >>> 0, old: before,
            asked: (before | WS_BORDER | 0x4) >>> 0 },
        { message: WM_STYLECHANGED, wParam: GWL_STYLE >>> 0, old: before, asked: after },
    ]);
    assert.ok(released.length > 0, 'the STYLESTRUCT is given back');

    seen.length = 0;
    fns.SetWindowLongA.handler([hwnd, GWL_EXSTYLE, 0x200]);
    assert.deepEqual(seen.map(s=>[s.message, s.wParam]),
        [[WM_STYLECHANGING, GWL_EXSTYLE >>> 0], [WM_STYLECHANGED, GWL_EXSTYLE >>> 0]]);

    seen.length = 0;
    fns.SetWindowLongA.handler([hwnd, GWL_USERDATA, 7]);
    assert.equal(seen.length, 0, 'only a style is asked about');

    // A minimized window stays so whatever style it is given, and is told so.
    const WS_MINIMIZE = 0x20000000;
    fns.SetWindowLongA.handler([hwnd, GWL_STYLE, after | WS_MINIMIZE]);
    seen.length = 0;
    fns.SetWindowLongA.handler([hwnd, GWL_STYLE, after]);
    assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) >>> 0,
        (after | WS_MINIMIZE) >>> 0);
    assert.equal(seen.at(-1)?.asked, (after | WS_MINIMIZE) >>> 0);
});

test('style notifications release the block for every synchronous answer', ()=>{
    for (const answer of [undefined, false, 1n])
    {
        let address = 0;
        const { fns, hwnd, released } = withWindow({ heap: true, reply: message=>{
            if (message.message === 0x7c || message.message === 0x7d)
            {
                address = message.lParam;
                return answer;
            }
            return 1;
        } });
        released.length = 0;
        const old = fns.GetWindowLongA.handler([hwnd, GWL_STYLE]);
        assert.equal(fns.SetWindowLongA.handler([hwnd, GWL_STYLE, 4]), old);
        assert.ok(address);
        assert.deepEqual(released, [address]);
    }
});

test('a failed style notification gives its guest block back exactly once', async()=>{
    const [changing, changed] = [0x7c, 0x7d];
    const error = new Error('failed window procedure');
    let fail = changing;
    let address = 0;
    const { fns, hwnd, released } = withWindow({ heap: true, reply: message=>{
        if (message.message !== fail)
        {
            return 1;
        }
        address = message.lParam;
        if (fail === changing)
        {
            throw error;
        }
        return Promise.reject(error);
    } });
    released.length = 0;
    const change = ()=>fns.SetWindowLongA.handler([hwnd, GWL_STYLE, 4]);
    assert.throws(change, error);
    assert.ok(address);
    assert.deepEqual(released, [address]);
    released.length = 0;
    fail = changed;
    const pending = change();
    assert.deepEqual(released, []);
    await assert.rejects(pending, error);
    assert.deepEqual(released, [address]);
});

test('SetLayeredWindowAttributes records what GetLayeredWindowAttributes reads back', async()=>{
    const { fns, memory, hwnd, errors } = withWindow();
    const GWL_EXSTYLE = -20;
    const WS_EX_LAYERED = 0x00080000;
    const [KEY, ALPHA, FLAGS, SIZE] = [0x5000, 0x5004, 0x5008, 0x5010];
    assert.equal(fns.SetLayeredWindowAttributes.handler([hwnd, 0, 0, 0x2]), 0,
        'a window not layered has none');
    assert.equal(errors.at(-1), 87);
    fns.SetWindowLongA.handler([hwnd, GWL_EXSTYLE, WS_EX_LAYERED]);
    assert.equal(fns.GetLayeredWindowAttributes.handler([hwnd, KEY, ALPHA, FLAGS]), 0,
        'layered, none set yet');

    // UpdateLayeredWindow gives it a picture of its own: still no attributes.
    memory.putU32s(SIZE, [10, 10]);
    assert.equal(await fns.UpdateLayeredWindow.handler([hwnd, 0, 0, SIZE, 0, 0, 0, 0, 0x4]), 1);
    assert.equal(fns.GetLayeredWindowAttributes.handler([hwnd, KEY, ALPHA, FLAGS]), 0);
    assert.equal(await fns.UpdateLayeredWindow.handler([hwnd, 0, 0, SIZE, 0, 0, 0, 0, 0x4 | 0x8]),
        0, 'ULW_EX_NORESIZE is the Indirect call\'s');

    assert.equal(await fns.SetLayeredWindowAttributes.handler([hwnd, 0x00ff00, 0x80, 0x2]), 1);
    assert.equal(await fns.UpdateLayeredWindow.handler([hwnd, 0, 0, SIZE, 0, 0, 0, 0, 0x4]), 0,
        'drawn by its attributes, it takes no picture');
    assert.equal(fns.GetLayeredWindowAttributes.handler([hwnd, KEY, ALPHA, FLAGS]), 1);
    assert.equal(memory.u32(KEY), 0x00ff00);
    assert.equal(memory.u32(ALPHA) & 0xff, 0x80);
    assert.equal(memory.u32(FLAGS), 0x2);

    fns.SetWindowLongA.handler([hwnd, GWL_EXSTYLE, 0]);
    fns.SetWindowLongA.handler([hwnd, GWL_EXSTYLE, WS_EX_LAYERED]);
    assert.equal(fns.GetLayeredWindowAttributes.handler([hwnd, KEY, ALPHA, FLAGS]), 0,
        'no longer layered, then layered again: forgotten');

    assert.equal(fns.SetLayeredWindowAttributes.handler([0x1234, 0, 0, 0]), 0, 'not a window');
    assert.deepEqual([argBytesOf(fns.SetLayeredWindowAttributes),
        argBytesOf(fns.GetLayeredWindowAttributes)], [16, 16]);
});

test('a window registers for touch that never comes; its display affinity round-trips', ()=>{
    const { fns, memory, hwnd } = withWindow();
    assert.equal(fns.RegisterTouchWindow.handler([hwnd, 0]), 1);
    assert.equal(fns.RegisterTouchWindow.handler([0x1234, 0]), 0, 'not a window');
    assert.equal(fns.IsTouchWindow.handler(), 0);
    assert.equal(fns.GetTouchInputInfo.handler(), 0,
        'no touch input handle was ever given');
    assert.equal(fns.CloseTouchInputHandle.handler(), 0);
    assert.equal(fns.UnregisterTouchWindow.handler([hwnd]), 1);

    assert.equal(fns.GetWindowDisplayAffinity.handler([hwnd, 0x5000]), 1);
    assert.equal(memory.u32(0x5000), 0, 'WDA_NONE');
    assert.equal(fns.SetWindowDisplayAffinity.handler([hwnd, 0x11]), 1);
    assert.equal(fns.GetWindowDisplayAffinity.handler([hwnd, 0x5000]), 1);
    assert.equal(memory.u32(0x5000), 0x11, 'WDA_EXCLUDEFROMCAPTURE');
    assert.equal(fns.SetWindowDisplayAffinity.handler([hwnd, 7]), 0, 'no such affinity');
});

test('UpdateLayeredWindow places a layered window and refuses one that is not', ()=>{
    const { fns, memory, hwnd, errors, divergences } = withWindow();
    const WS_EX_LAYERED = 0x00080000;
    const [AT, SIZE, ULW_ALPHA] = [0x5100, 0x5108, 0x2];
    memory.putU32s(AT, [40, 50]);
    memory.putU32s(SIZE, [120, 90]);
    assert.equal(fns.UpdateLayeredWindow.handler([hwnd, 0, AT, SIZE, 0, 0, 0, 0, ULW_ALPHA]), 0,
        'a window made without WS_EX_LAYERED');
    assert.equal(errors.at(-1), 87, 'ERROR_INVALID_PARAMETER');

    memory.putString(TITLE, 'Splash');
    const layered = fns.CreateWindowExA.handler([WS_EX_LAYERED, CLASS_NAME, TITLE, 0, 0, 0, 10, 10,
        0, 0, HINSTANCE, 0]);
    assert.equal(fns.UpdateLayeredWindow.handler([layered, 0, AT, SIZE, 0, 0, 0, 0, ULW_ALPHA]),
        1);
    fns.GetWindowRect.handler([layered, RECT_BUFFER]);
    assert.deepEqual([RECT.left, RECT.top, RECT.right, RECT.bottom]
        .map(field=>memory.u32(RECT_BUFFER + field)), [40, 50, 160, 140], 'moved and sized');
    assert.equal(divergences.filter(one=>one.startsWith('UpdateLayeredWindow')).length, 1,
        'its alpha, drawn opaque, said');
    assert.equal(fns.UpdateLayeredWindow.handler([layered, 0, 0, 0, 0, 0, 0, 0, 0]), 1,
        'nothing given: left as it is');
    assert.equal(argBytesOf(fns.UpdateLayeredWindow), 36);
});

test('the extra bytes a class asked for are the window\'s own storage', ()=>{
    const { fns, memory } = withWindow({ windowExtra: 8 });
    const first = createWindow(fns, memory);
    const second = createWindow(fns, memory);

    fns.SetWindowLongA.handler([first, 4, 0x1111]);
    assert.equal(fns.GetWindowLongA.handler([first, 4]), 0x1111);
    assert.equal(fns.GetWindowLongA.handler([second, 4]), 0,
        'two windows of one class do not share their extra bytes');

    assert.equal(fns.GetWindowLongA.handler([first, 8]), 0,
        'a DWORD at offset 8 does not fit in 8 bytes of extra');
    assert.equal(fns.SetWindowLongA.handler([first, 8, 0x2222]), 0);
    assert.equal(fns.GetWindowLongA.handler([first, 4]), 0x1111,
        'and the refused write did not spill into the neighbour');
});

test('a window word is a 16-bit view of the same extra bytes', ()=>{
    const { fns, memory } = withWindow({ windowExtra: 8 });
    const hwnd = createWindow(fns, memory);

    assert.equal(fns.SetWindowWord.handler([hwnd, 0, 0x1234]), 0);
    assert.equal(fns.SetWindowWord.handler([hwnd, 2, 0x5678]), 0);
    assert.equal(fns.GetWindowWord.handler([hwnd, 0]), 0x1234);
    assert.equal(fns.GetWindowLongA.handler([hwnd, 0]), 0x56781234,
        'the two words are the halves of the long at the same offset');
    assert.equal(fns.SetWindowWord.handler([hwnd, 0, 0x10001]), 0x1234, 'answers the old word');
    assert.equal(fns.GetWindowWord.handler([hwnd, 0]), 1, 'and keeps only a word');
    assert.equal(fns.GetWindowWord.handler([hwnd, 7]), 0, 'a word at 7 does not fit in 8');
    assert.equal(fns.SetWindowWord.handler([hwnd, 7, 1]), 0);
    assert.deepEqual([argBytesOf(fns.GetWindowWord), argBytesOf(fns.SetWindowWord)], [8, 12]);
});

test('a class that asked for no extra bytes has none', ()=>{
    const { fns, hwnd } = withWindow();

    assert.equal(fns.SetWindowLongA.handler([hwnd, 0, 0x1234]), 0);
    assert.equal(fns.GetWindowLongA.handler([hwnd, 0]), 0);
});

test('the first window shown makes the application active before the call returns', ()=>{
    // user32's message tests: WmCreatePopupSeq (CreateWindow with WS_VISIBLE)
    // and WmShowOverlappedSeq (ShowWindow on a hidden window) both follow
    // WM_SHOWWINDOW(1) with WM_ACTIVATEAPP(1), WM_NCACTIVATE(1),
    // WM_ACTIVATE(WA_ACTIVE) and WM_SETFOCUS, all sent. WM_ACTIVATEAPP goes
    // to every top-level window of the application, a hidden one too; a
    // window made hidden is activated by nothing until it is shown. Between
    // the two, the activation brings the window to the top: a
    // WM_WINDOWPOSCHANGING, and no WM_WINDOWPOSCHANGED as nothing moved.
    const WM_ACTIVATEAPP = 0x001c;
    const WM_ACTIVATE = 0x0006;
    const WM_SETFOCUS = 0x0007;
    const { memory, fns, dispatched, queue } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hidden = createWindow(fns, memory);
    assert.deepEqual(dispatched.map(entry=>entry.message),
        [WM_GETMINMAXINFO, WM_NCCREATE, WM_NCCALCSIZE, WM_CREATE]);
    assert.equal(fns.GetActiveWindow.handler(), 0, 'a window made hidden is not activated');
    dispatched.length = 0;

    const shown = createWindow(fns, memory, { style: WS_VISIBLE });
    assert.deepEqual(dispatched.map(({ hwnd, message, wParam })=>[hwnd, message, wParam]), [
        [shown, WM_GETMINMAXINFO, 0], [shown, WM_NCCREATE, 0], [shown, WM_NCCALCSIZE, 0],
        [shown, WM_CREATE, 0],
        [shown, WM_SIZE, 0], [shown, WM_MOVE, 0],
        [shown, WM_SHOWWINDOW, 1], [shown, WM_WINDOWPOSCHANGING, 0],
        [shown, WM_ACTIVATEAPP, 1], [hidden, WM_ACTIVATEAPP, 1],
        [shown, WM_NCACTIVATE, 1], [shown, WM_ACTIVATE, 1], [shown, WM_SETFOCUS, 0],
        [shown, WM_NCPAINT, 1],
    ]);
    assert.deepEqual(dispatched.filter(entry=>entry.message !== WM_WINDOWPOSCHANGING)
        .slice(6, 11).map(entry=>entry.lParam), [0, 0, 0, 0, 0],
    'no thread of this program had the activation, and no window');
    assert.equal(queue.depth(), 0, 'nothing of it was posted');
    assert.equal(fns.GetActiveWindow.handler(), shown);
    assert.equal(fns.GetFocus.handler(), shown);

    // With the active window gone nothing of the application is active, and
    // the next window shown makes it the active application again.
    fns.DestroyWindow.handler([shown]);
    dispatched.length = 0;
    fns.ShowWindow.handler([hidden, SW_SHOW]);
    // WmShowOverlappedSeq: the activation inside the SetWindowPos, before
    // WM_WINDOWPOSCHANGED, and the size and place an overlapped window was
    // not told when it was made after it.
    assert.deepEqual(dispatched.map(({ hwnd, message, wParam })=>[hwnd, message, wParam]), [
        [hidden, WM_SHOWWINDOW, 1], [hidden, WM_WINDOWPOSCHANGING, 0], [hidden, WM_NCPAINT, 1],
        [hidden, WM_WINDOWPOSCHANGING, 0], [hidden, WM_ACTIVATEAPP, 1],
        [hidden, WM_NCACTIVATE, 1], [hidden, WM_ACTIVATE, 1],
        [hidden, WM_SETFOCUS, 0], [hidden, WM_WINDOWPOSCHANGED, 0], [hidden, WM_SIZE, 0],
        [hidden, WM_MOVE, 0],
    ], 'with no window active, the application is activated again');
});

test('a window that takes the activation is told, and the one it replaced is told it lost it', ()=>{
    // user32's message tests, SetActiveWindowSeq2: the window losing the
    // activation hears WM_NCACTIVATE(0) and WM_ACTIVATE(WA_INACTIVE), the one
    // gaining it WM_NCACTIVATE(1) and WM_ACTIVATE(WA_ACTIVE), and then the
    // focus moves -- WM_KILLFOCUS, WM_SETFOCUS -- all sent. A second window
    // of the same application is no news to the application: no
    // WM_ACTIVATEAPP. A program that shows a second window, or makes another
    // render window for a mode change, activates its mouse and clips its
    // cursor only in the window it has been told is active.
    const WM_ACTIVATE = 0x0006;
    const WM_SETFOCUS = 0x0007;
    const WM_KILLFOCUS = 0x0008;
    const WA_ACTIVE = 1;
    const WA_INACTIVE = 0;
    const context = setup();
    putClass(context.memory);
    context.fns.RegisterClassA.handler([CLASS_STRUCT]);
    const first = createWindow(context.fns, context.memory, { style: WS_VISIBLE });
    context.dispatched.length = 0;
    const second = createWindow(context.fns, context.memory, { style: WS_VISIBLE });

    assert.deepEqual(context.dispatched.map(({ hwnd, message, wParam, lParam })=>
        [hwnd, message, wParam, lParam >>> 0]), [
        [first, WM_NCACTIVATE, 0, 0], [first, WM_ACTIVATE, WA_INACTIVE, second],
        [second, WM_NCACTIVATE, 1, 0], [second, WM_ACTIVATE, WA_ACTIVE, first],
        [first, WM_KILLFOCUS, second, 0], [second, WM_SETFOCUS, first, 0],
        [second, WM_NCPAINT, 1, 0],
    ]);
    assert.equal(context.queue.depth(), 0, 'sent before the call returns, none of it posted');
});

test('who asks to be told of the activation hears of it at once and at each move, a window'
    + ' destroyed and the desktop included, as the window service answers from then on', ()=>{
    const thread = { id: 2, name: 'thread-2', state: 'running' };
    /** @type {((thread: any) => void)[]} */
    const ended = [];
    const { fns, memory, service } = setup({ caller: { current: thread },
        onThreadEnd: listener=>ended.push(listener) });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const first = createWindow(fns, memory, { style: WS_VISIBLE });
    const windows = /** @type {any} */ (service);
    /** @type {number[]} */
    const told = [];
    windows.whenActivationMoves((/** @type {number} */ hwnd)=>{
        told.push(hwnd);
        assert.ok(hwnd === 0 || windows.active() === hwnd, 'as the service answers from then on');
    });
    assert.deepEqual(told.splice(0), [first], 'where it is now');
    const second = createWindow(fns, memory, { style: WS_VISIBLE });
    assert.equal(told.splice(0).at(-1), second);
    fns.SetActiveWindow.handler([first]);
    assert.equal(told.splice(0).at(-1), first);
    fns.DestroyWindow.handler([first]);
    const after = told.splice(0);
    assert.ok(after.length > 0 && !after.includes(first), `gone, and told ${after}`);
    fns.SetForegroundWindow.handler([second]);
    told.length = 0;
    fns.SetForegroundWindow.handler([fns.GetDesktopWindow.handler()]);
    assert.ok(told.length > 0 && told.at(-1) !== second);
    fns.SetForegroundWindow.handler([second]);
    told.length = 0;
    // The thread that made it ends, and the window is gone though nobody has looked for it yet.
    ended.forEach(listener=>listener(thread));
    assert.deepEqual(told.splice(0), [0]);
    thread.state = 'terminated';
    assert.equal(fns.IsWindow.handler([second]), 0);
    assert.equal(told.at(-1), 0, 'the window of a thread that ended');
});

test('activation leaving the application for the desktop tells it WM_ACTIVATEAPP(0), and '
    + 'coming back WM_ACTIVATEAPP(1)', ()=>{
    // user32's message tests (SetForegroundWindowSeq): SetForegroundWindow
    // of the desktop away from the application's foreground window sends
    // that window WM_NCACTIVATE(0), WM_ACTIVATE(WA_INACTIVE),
    // WM_ACTIVATEAPP(0) and WM_KILLFOCUS. WM_ACTIVATEAPP is documented as
    // sent to the application whose window is being activated and to the
    // one whose window is being deactivated -- here, to each of its
    // top-level windows, as when it first became active.
    const WM_ACTIVATEAPP = 0x001c;
    const WM_ACTIVATE = 0x0006;
    const WM_SETFOCUS = 0x0007;
    const WM_KILLFOCUS = 0x0008;
    const context = setup();
    const { fns, memory, dispatched } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const hidden = createWindow(fns, memory);
    fns.SetForegroundWindow.handler([hwnd]);
    const told = ()=>dispatched.filter(entry=>entry.hwnd === hwnd || entry.hwnd === hidden)
        .map(({ hwnd: to, message, wParam })=>[to, message,
            message === WM_KILLFOCUS || message === WM_SETFOCUS ? 0 : wParam]);
    dispatched.length = 0;

    fns.SetForegroundWindow.handler([fns.GetDesktopWindow.handler()]);
    assert.deepEqual(told(), [[hwnd, WM_NCACTIVATE, 0], [hwnd, WM_ACTIVATE, 0],
        [hwnd, WM_ACTIVATEAPP, 0], [hidden, WM_ACTIVATEAPP, 0], [hwnd, WM_KILLFOCUS, 0]]);

    dispatched.length = 0;
    fns.SetForegroundWindow.handler([hwnd]);
    assert.deepEqual(told(), [[hwnd, WM_ACTIVATEAPP, 1], [hidden, WM_ACTIVATEAPP, 1],
        [hwnd, WM_NCACTIVATE, 1], [hwnd, WM_ACTIVATE, 1], [hwnd, WM_SETFOCUS, 0]]);
});

test('with the desktop in the foreground the application has no active window, focus or '
    + 'foreground window, until it takes them back', ()=>{
    // user32's window tests (test_SetFocus, test_SetForegroundWindow): after
    // SetForegroundWindow of the desktop, a window of the application shown
    // with SW_SHOWNA leaves GetFocus, GetActiveWindow and GetForegroundWindow
    // all answering NULL.
    const SW_SHOWNA = 8;
    const context = setup();
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    fns.SetForegroundWindow.handler([hwnd]);
    const state = ()=>[fns.GetActiveWindow.handler(), fns.GetForegroundWindow.handler(),
        fns.GetFocus.handler()];
    assert.deepEqual(state(), [hwnd, hwnd, hwnd]);

    fns.SetForegroundWindow.handler([fns.GetDesktopWindow.handler()]);
    assert.deepEqual(state(), [0, 0, 0]);
    const other = createWindow(fns, memory);
    fns.ShowWindow.handler([other, SW_SHOWNA]);
    assert.deepEqual(state(), [0, 0, 0], 'a window shown without activating changes none');

    fns.SetForegroundWindow.handler([hwnd]);
    assert.deepEqual(state(), [hwnd, hwnd, hwnd]);
});

test('SetFocus into another window sends the activation set, then the focus', ()=>{
    const context = setup();
    putClass(context.memory);
    context.fns.RegisterClassA.handler([CLASS_STRUCT]);
    const first = createWindow(context.fns, context.memory, { style: WS_VISIBLE });
    const second = createWindow(context.fns, context.memory, { style: WS_VISIBLE });
    context.fns.SetFocus.handler([second]);
    context.dispatched.length = 0;

    context.fns.SetFocus.handler([first]);

    assert.deepEqual(context.dispatched.map(call=>[call.hwnd, call.message, call.wParam]), [
        [second, WM_NCACTIVATE, 0], [second, 0x0006, 0], [first, WM_NCACTIVATE, 1],
        [first, 0x0006, 1], [second, 0x0008, first], [first, 0x0007, second],
    ], 'sent before the call returns: NCACTIVATE, ACTIVATE, then KILLFOCUS and SETFOCUS');
});

test('a window whose procedure says the pointer passes through passes it beneath', ()=>{
    // user32's window tests (WindowFromPoint): the window under the point is
    // asked WM_NCHITTEST, and one that answers HTTRANSPARENT has the click go
    // to the window beneath it, which WindowFromPoint answers as well. As
    // documented for WM_NCHITTEST, the answer is where the pointer is: a
    // client area the procedure calls a caption takes the frame's form of
    // the message, the screen point in lParam.
    const WM_NCHITTEST = 0x0084;
    const WM_NCLBUTTONDOWN = 0x00a1;
    const HTTRANSPARENT = 0xffffffff;
    const HTCLIENT = 1;
    const HTCAPTION = 2;
    const POINT = TEXT_BUFFER;
    let transparent = 0;
    let caption = 0;
    const context = setup({ reply: message=>{
        if (message.message !== WM_NCHITTEST)
        {
            return 0;
        }
        return message.hwnd === transparent ? HTTRANSPARENT
            : message.hwnd === caption ? HTCAPTION : HTCLIENT;
    } });
    const { fns, memory, queue, dispatched } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const parent = createWindow(fns, memory, { style: WS_VISIBLE });
    /** A child over the same square as the one made before it, beneath it. */
    const square = ()=>createWindow(fns, memory,
        { style: WS_CHILD | WS_VISIBLE, parent, x: 10, y: 10, width: 100, height: 100 });
    const over = square();
    const under = square();
    transparent = over;
    memory.putU32s(POINT, [5, 5]);
    fns.ClientToScreen.handler([over, POINT]);
    const [x, y] = [memory.u32(POINT), memory.u32(POINT + 4)];
    /** Clicks there as the input layer does, and takes the press. */
    const press = ()=>{
        queue.post({ hwnd: 0, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0, x, y });
        dispatched.length = 0;
        assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
        return [MSG.hwnd, MSG.message, MSG.wParam, MSG.lParam]
            .map(at=>memory.u32(MSG_BUFFER + at));
    };

    assert.deepEqual(press(), [under, WM_LBUTTONDOWN, 1, (5 << 16 | 5) >>> 0]);
    const asked = dispatched.find(entry=>entry.hwnd === over && entry.message === WM_NCHITTEST);
    assert.equal(asked?.lParam >>> 0, (y << 16 | x) >>> 0, 'asked, with the screen point');
    assert.equal(fns.WindowFromPoint.handler([x, y]), under);

    caption = under;
    assert.deepEqual(press(), [under, WM_NCLBUTTONDOWN, HTCAPTION, (y << 16 | x) >>> 0]);
});

test('a PeekMessage inside a hit test keeps its own range and removal flag', async()=>{
    const WM_NCHITTEST = 0x0084;
    const HTCLIENT = 1;
    const other = 0x0401;
    let hits = 0;
    /** @type {any} */
    let peek;
    const { fns, memory, queue } = setup({ reply: message=>{
        if (message.message !== WM_NCHITTEST)
        {
            return 0;
        }
        hits++;
        assert.equal(peek([TEXT_BUFFER, 0, other, other, PM_NOREMOVE]), 0);
        return Promise.resolve(HTCLIENT);
    } });
    peek = fns.PeekMessageA.handler;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    memory.putU32s(TEXT_BUFFER, [5, 5]);
    fns.ClientToScreen.handler([hwnd, TEXT_BUFFER]);
    queue.post({ hwnd: 0, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0,
        x: memory.u32(TEXT_BUFFER), y: memory.u32(TEXT_BUFFER + 4) });
    const args = [MSG_BUFFER, hwnd, WM_LBUTTONDOWN, WM_LBUTTONDOWN, PM_REMOVE];
    assert.equal(await peek(args), 1);
    assert.equal(hits, 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_LBUTTONDOWN);
    assert.equal(await peek(args), 0, 'the outer call removed it');
});

test('a range of messages asked for takes a click in the form the program\'s procedure '
    + 'gives it, not the one it arrived in', ()=>{
    // PeekMessage and GetMessage retrieve only the messages in the range
    // asked for, and a mouse message's form is settled as it is retrieved:
    // user32's window tests (test_mouse_input) take the second click of a
    // pair over a frame as a client message once the window has the
    // capture. A click a procedure calls a caption is not taken by a range
    // of client messages and is by the frame's; a peek that leaves it sees
    // that form too; and the other way round.
    const WM_NCHITTEST = 0x0084;
    const WM_NCLBUTTONDOWN = 0x00a1;
    const WM_NCMOUSEFIRST = 0x00a0;
    const WM_NCMOUSELAST = 0x00ad;
    const WM_MOUSEFIRST = 0x0200;
    const WM_MOUSELAST = 0x020e;
    const WS_CAPTION = 0x00c00000;
    const HTCLIENT = 1;
    const HTCAPTION = 2;
    let hit = HTCAPTION;
    const context = setup({ reply: message=>(message.message === WM_NCHITTEST ? hit : 0) });
    const { fns, memory, queue } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    /** @param {number} first @param {number} last @param {number} how */
    const peek = (first, last, how)=>(fns.PeekMessageA.handler([MSG_BUFFER, 0, first, last,
        how]) === 0 ? null : [MSG.message, MSG.wParam].map(at=>memory.u32(MSG_BUFFER + at)));

    const plain = createWindow(fns, memory, { style: WS_VISIBLE });
    memory.putU32s(TEXT_BUFFER, [5, 5]);
    fns.ClientToScreen.handler([plain, TEXT_BUFFER]);
    queue.post({ hwnd: 0, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0,
        x: memory.u32(TEXT_BUFFER), y: memory.u32(TEXT_BUFFER + 4) });
    assert.equal(peek(WM_MOUSEFIRST, WM_MOUSELAST, PM_REMOVE), null, 'not a client message');
    assert.deepEqual(peek(WM_NCMOUSEFIRST, WM_NCMOUSELAST, PM_NOREMOVE),
        [WM_NCLBUTTONDOWN, HTCAPTION]);
    assert.deepEqual(peek(WM_NCMOUSEFIRST, WM_NCMOUSELAST, PM_REMOVE),
        [WM_NCLBUTTONDOWN, HTCAPTION]);
    fns.DestroyWindow.handler([plain]);

    hit = HTCLIENT;
    const framed = createWindow(fns, memory, { style: WS_CAPTION | WS_VISIBLE });
    fns.GetWindowRect.handler([framed, TEXT_BUFFER]);
    queue.post({ hwnd: 0, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0,
        x: memory.u32(TEXT_BUFFER) + 40, y: memory.u32(TEXT_BUFFER + 4) + 8 });
    assert.equal(peek(WM_NCMOUSEFIRST, WM_NCMOUSELAST, PM_REMOVE), null, 'not a frame message');
    assert.equal(peek(WM_MOUSEFIRST, WM_MOUSELAST, PM_REMOVE)?.[0], WM_LBUTTONDOWN);
});

test('WM_SETCURSOR is sent to the window under the pointer as each mouse message is taken', ()=>{
    // user32's message tests (WmMove_mouse): WM_SETCURSOR, its lParam the
    // hit and the mouse message, is sent before each WM_MOUSEMOVE the pointer
    // makes; documented as sent to the window the cursor moves in when the
    // mouse is not captured. Over the frame the hit is the frame's, and the
    // message the client one. A mouse message a program posted itself is no
    // move of the cursor, and a look that leaves the message sends nothing.
    const WM_SETCURSOR = 0x0020;
    const WM_MOUSEMOVE = 0x0200;
    const WS_CAPTION = 0x00c00000;
    const HTCLIENT = 1;
    const HTCAPTION = 2;
    const WM_NCHITTEST = 0x0084;
    // The window's procedure leaves the hit test to the default one, as a
    // program's does; the tests pin the messages around it, not it.
    /** @type {any} */
    let table = null;
    const context = setup({ reply: message=>(message.message === WM_NCHITTEST
        ? table.DefWindowProcA.handler([message.hwnd, message.message, message.wParam,
            message.lParam]) : 0) });
    table = context.fns;
    putClass(context.memory);
    context.fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(context.fns, context.memory, { style: WS_CAPTION | WS_VISIBLE });
    /** Takes what is queued, and answers what was sent on the way. */
    const take = (/** @type {number} */ how = PM_REMOVE)=>{
        context.dispatched.length = 0;
        context.fns.PeekMessageA.handler([MSG_BUFFER, 0, WM_MOUSEMOVE, WM_MOUSEMOVE + 0x0d, how]);
        return context.dispatched.filter(({ message })=>message !== WM_NCHITTEST)
            .map(({ hwnd: to, message, wParam, lParam })=>[to, message, wParam, lParam >>> 0]);
    };
    const move = (/** @type {number} */ x, /** @type {number} */ y)=>context.queue.post(
        { hwnd: 0, message: WM_MOUSEMOVE, wParam: 0, lParam: 0, x, y });

    move(60, 80);
    assert.deepEqual(take(PM_NOREMOVE), [], 'a look sends nothing');
    assert.deepEqual(take(), [[hwnd, WM_SETCURSOR, hwnd, (WM_MOUSEMOVE << 16 | HTCLIENT) >>> 0]]);
    assert.equal(context.memory.u32(MSG_BUFFER + MSG.message), WM_MOUSEMOVE, 'then the move');

    move(60, 30);
    context.dispatched.length = 0;
    context.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0x00a0, 0x00a0, PM_REMOVE]);
    const told = context.dispatched.filter(({ message })=>message !== WM_NCHITTEST);
    assert.deepEqual(told.map(({ message, lParam })=>[message, lParam >>> 0]),
        [[WM_SETCURSOR, (WM_MOUSEMOVE << 16 | HTCAPTION) >>> 0]], 'over the caption');

    context.queue.post({ hwnd, message: WM_MOUSEMOVE, wParam: 0, lParam: 0 });
    assert.deepEqual(take(), [], 'posted by the program');

    context.fns.SetCapture.handler([hwnd]);
    move(61, 80);
    assert.deepEqual(take(), [], 'captured');
});

test('a second press soon and near is a double click, for a class that asks for them', ()=>{
    const [DOWN, DOUBLE, RIGHT, FRAME, CS_DBLCLKS, GCL_STYLE] = [0x0201, 0x0203, 0x0204, 0x00a1,
        0x0008, -26];
    const WM_NCHITTEST = 0x0084;
    /** @type {any} */
    let table = null;
    const context = setup({ reply: message=>(message.message === WM_NCHITTEST
        ? table.DefWindowProcA.handler([message.hwnd, message.message, message.wParam,
            message.lParam]) : 0) });
    table = context.fns;
    putClass(context.memory);
    context.fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(context.fns, context.memory, { style: 0x00c00000 | WS_VISIBLE });
    while (context.queue.depth() > 0)
    {
        context.queue.peek({ hwnd: null, first: 0, last: 0, remove: true });
    }
    let clock = 1000;
    /**
     * A press by the mouse `after` ms on, looked at and then taken: both as the program gets it.
     *
     * @param {number} [after] @param {number} [x] @param {number} [message] @param {number} [y]
     */
    const press = (after = 100, x = 60, message = DOWN, y = 80)=>{
        clock += after;
        context.queue.post({ hwnd: 0, message, wParam: 1, lParam: 0, x, y, time: clock });
        return [PM_NOREMOVE, PM_REMOVE].map(how=>{
            context.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, how]);
            return context.memory.u32(MSG_BUFFER + MSG.message);
        });
    };
    /** @param {number} message */
    const both = message=>[message, message];
    assert.deepEqual([press(), press()], [both(DOWN), both(DOWN)], 'a class without the style');
    context.fns.SetClassLongA.handler([hwnd, GCL_STYLE, CS_DBLCLKS]);
    assert.deepEqual([press(1000), press(), press(), press()],
        [both(DOWN), both(DOUBLE), both(DOWN), both(DOUBLE)], 'each pair is one');
    assert.deepEqual([press(1000), press(501)], [both(DOWN), both(DOWN)], 'too late');
    assert.deepEqual([press(1000), press(100, 63)], [both(DOWN), both(DOWN)], 'too far');
    assert.deepEqual([press(1000), press(100, 62)], [both(DOWN), both(DOUBLE)]);
    assert.deepEqual([press(1000), press(100, 60, RIGHT)], [both(DOWN), both(RIGHT)],
        'another button');
    context.fns.SetClassLongA.handler([hwnd, GCL_STYLE, 0]);
    assert.deepEqual([press(1000, 60, DOWN, 30), press(100, 60, DOWN, 30)],
        [both(FRAME), both(FRAME + 2)], 'the frame always');
    // What a program posts is as it is.
    context.fns.SetClassLongA.handler([hwnd, GCL_STYLE, CS_DBLCLKS]);
    for (let twice = 0; twice < 2; twice++)
    {
        context.queue.post({ hwnd, message: DOWN, wParam: 1, lParam: 0 });
        context.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
        assert.equal(context.memory.u32(MSG_BUFFER + MSG.message), DOWN);
    }
});

test('the owner of a popup menu is told of it in order, and nothing with TPM_NONOTIFY', async()=>{
    const [ENTERLOOP, INIT, INITPOPUP, SELECT, UNINITPOPUP, EXITLOOP] = [0x0211, 0x0116, 0x0117,
        0x011f, 0x0125, 0x0212];
    const told = new Set([ENTERLOOP, INIT, INITPOPUP, SELECT, UNINITPOPUP, EXITLOOP]);
    const [VK_DOWN, VK_RETURN, TPM_NONOTIFY, TPM_RETURNCMD] = [0x28, 0x0d, 0x80, 0x100];
    const { fns, memory, queue, dispatched } = setup({ heap: true,
        reply: (/** @type {any} */ { message })=>(message === 0x0081 ? 1 : 0) });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = await createWindow(fns, memory, { style: WS_VISIBLE });
    const menu = fns.CreatePopupMenu.handler();
    fns.AppendMenuA.handler([menu, 0, 7, memory.putString(CLASS_NAME, 'Item')]);
    for (const [flags, expected] of /** @type {[number, number[][]][]} */ ([
        [TPM_RETURNCMD, [[ENTERLOOP, 1, 0], [INIT, menu, 0], [INITPOPUP, menu, 0],
            [SELECT, 0x0080_0007, menu], [UNINITPOPUP, menu, 0], [SELECT, 0xffff_0000, 0],
            [EXITLOOP, 1, 0]]],
        [TPM_RETURNCMD | TPM_NONOTIFY, []]]))
    {
        dispatched.length = 0;
        for (const key of [VK_DOWN, VK_RETURN])
        {
            queue.post({ hwnd, message: WM_KEYDOWN, wParam: key, lParam: 0 });
        }
        assert.equal(await fns.TrackPopupMenu.handler([menu, flags, 0, 0, 0, hwnd, 0]), 7);
        assert.deepEqual(dispatched.filter(({ message })=>told.has(message))
            .map(({ message, wParam, lParam })=>[message, wParam >>> 0, lParam >>> 0]), expected);
    }
});

test('a double click on the caption maximizes a window with the box, and restores it', async()=>{
    const [WS_MAXIMIZE, WS_MAXIMIZEBOX, FRAME_DOUBLE, HTCAPTION] = [0x01000000, 0x00010000, 0x00a3,
        2];
    const context = setup({ reply: message=>context.fns.DefWindowProcA.handler([message.hwnd,
        message.message, message.wParam, message.lParam]) });
    putClass(context.memory);
    context.fns.RegisterClassA.handler([CLASS_STRUCT]);
    for (const [box, maximized] of [[WS_MAXIMIZEBOX, WS_MAXIMIZE], [0, 0]])
    {
        const hwnd = await createWindow(context.fns, context.memory,
            { style: 0x00c00000 | WS_VISIBLE | box });
        for (const expected of [maximized, 0])
        {
            await context.fns.SendMessageA.handler([hwnd, FRAME_DOUBLE, HTCAPTION, 0]);
            assert.equal(context.fns.GetWindowLongA.handler([hwnd, -16]) & WS_MAXIMIZE, expected);
        }
    }
});

test('a press activates its window as the program takes it, unless the window says not to', ()=>{
    const WM_MOUSEACTIVATE = 0x0021;
    const MA_NOACTIVATEANDEAT = 4;
    /** @type {number} */
    let refuse = 0;
    const context = setup({
        reply: (/** @type {any} */ message)=>(message.message === WM_MOUSEACTIVATE
            && message.hwnd === refuse ? MA_NOACTIVATEANDEAT : 0),
    });
    putClass(context.memory);
    context.fns.RegisterClassA.handler([CLASS_STRUCT]);
    const first = createWindow(context.fns, context.memory, { style: WS_VISIBLE });
    const second = createWindow(context.fns, context.memory, { style: WS_VISIBLE });
    while (context.queue.depth() > 0)
    {
        context.queue.peek({ hwnd: null, first: 0, last: 0, remove: true });
    }
    assert.equal(context.fns.GetActiveWindow.handler(), second);

    // The window procedure answers zero, so the default procedure's
    // MA_ACTIVATE stands: activated by the click, and the click delivered.
    context.dispatched.length = 0;
    context.queue.post({ hwnd: first, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0x00050005 });
    context.fns.PeekMessageA.handler([MSG_BUFFER, 0, WM_LBUTTONDOWN, WM_LBUTTONDOWN, PM_REMOVE]);
    assert.equal(context.memory.u32(MSG_BUFFER + 4), WM_LBUTTONDOWN, 'the press is delivered');
    assert.equal(context.fns.GetActiveWindow.handler(), first);
    const asked = context.dispatched.find(call=>call.message === WM_MOUSEACTIVATE);
    assert.equal(asked?.wParam, first, 'asked with its top-level window');
    assert.equal(asked?.lParam >>> 0, (WM_LBUTTONDOWN << 16 | 1) >>> 0, 'and the hit and message');
    assert.equal(context.dispatched.find(call=>call.hwnd === first && call.message === 0x0006)
        ?.wParam, 2, 'WA_CLICKACTIVE');

    // One that refuses and eats the click keeps things as they were.
    refuse = second;
    context.queue.post({ hwnd: second, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0 });
    assert.equal(context.fns.PeekMessageA.handler(
        [MSG_BUFFER, 0, WM_LBUTTONDOWN, WM_LBUTTONDOWN, PM_REMOVE]), 0, 'eaten');
    assert.equal(context.fns.GetActiveWindow.handler(), first, 'and not activated');
});

// --- the message queue ---

test('PostMessageA refuses a window that has been destroyed', ()=>{
    const { fns, queue, hwnd } = withWindow();
    fns.DestroyWindow.handler([hwnd]);
    const depth = queue.depth();

    assert.equal(fns.PostMessageA.handler([hwnd, WM_USER, 0, 0]), 0);
    assert.equal(queue.depth(), depth, 'and queued nothing on the way out');
});

test('PostMessageA with no window posts to the thread', ()=>{
    const { fns, queue } = setup();

    assert.equal(fns.PostMessageA.handler([0, WM_USER, 1, 2]), 1);
    assert.equal(queue.depth(), 1);
});

test('PeekMessageA on an empty queue reports nothing and writes nothing', ()=>{
    const { fns, memory } = setup();
    memory.fill(MSG_BUFFER, MSG.SIZE / 4);

    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0);
    assert.equal(memory.u32(MSG_BUFFER), UNTOUCHED);
});

test('PeekMessageA writes MSG at the documented offsets', ()=>{
    const { fns, memory, queue, hwnd } = withWindow();
    queue.post({ hwnd, message: WM_USER, wParam: 0x1111, lParam: 0x2222, time: 7, x: 3, y: 4 });

    const args = [MSG_BUFFER, 0, 0, 0, PM_REMOVE];
    Object.defineProperty(args, Symbol.iterator, { get: ()=>assert.fail('iterated the call') });
    assert.equal(fns.PeekMessageA.handler(args), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.hwnd), hwnd);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_USER);
    assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 0x1111);
    assert.equal(memory.u32(MSG_BUFFER + MSG.lParam), 0x2222);
    assert.equal(memory.u32(MSG_BUFFER + MSG.time), 7);
    assert.equal(memory.u32(MSG_BUFFER + MSG.ptX), 3);
    assert.equal(memory.u32(MSG_BUFFER + MSG.ptY), 4);
});

test('looking at a posted message walks only the hooks on its thread in place', async()=>{
    const caller = { current: { id: 1, name: 'main' } };
    const { fns, memory, queue, called } = setup({ caller });
    assert.ok(fns.SetWindowsHookExA.handler([WH_GETMESSAGE, HOOK_PROC, 0, 2]));
    queue.post({ hwnd: 0, message: WM_USER, wParam: 7, lParam: 8, time: 0, x: 0, y: 0 });
    const args = [MSG_BUFFER, 0, WM_USER, WM_USER, PM_NOREMOVE];
    const peek = fns.PeekMessageA.handler;
    const made = await bytesPerCall(()=>{ peek(args); }, { calls: 60000 });
    assert.equal(peek(args), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 7);
    assert.equal(queue.depth(), 1);
    assert.equal(called.length, 0);
    assert.ok(made < 4, `${made} bytes a look`);
});

test('PM_NOREMOVE leaves the message for whoever asks next', ()=>{
    const { fns, queue, hwnd } = withWindow();
    queue.post({ hwnd, message: WM_USER, wParam: 0, lParam: 0 });

    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_NOREMOVE]), 1);
    assert.equal(queue.depth(), 1, 'looking is not taking');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(queue.depth(), 0);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0);
});

test('PeekMessageA only reports messages for the window it was asked about', ()=>{
    const { fns, memory, queue, hwnd } = withWindow();
    const other = createWindow(fns, memory);
    queue.post({ hwnd: other, message: WM_USER, wParam: 0, lParam: 0 });

    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, hwnd, 0, 0, PM_REMOVE]), 0);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, other, 0, 0, PM_REMOVE]), 1);
});

test('messages for a window are taken only by the thread that made it', ()=>{
    // A second thread that took an apartment's COM call posted to the first
    // thread's window would find nothing of its own to run, and the caller
    // would wait for ever.
    const maker = { id: 1, name: 'maker' };
    const another = { id: 2, name: 'another' };
    const caller = { current: /** @type {unknown} */ (maker) };
    const { fns, memory } = setup({ caller });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);

    caller.current = another;
    assert.equal(fns.PostMessageA.handler([hwnd, WM_USER, 0, 0]), 1);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0,
        'passed by for the thread that owns it');
    caller.current = maker;
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_USER);
});

test('another thread\'s window is read from its caption, not sent WM_GETTEXT', ()=>{
    // The owner may be waiting on the very thread that asks -- a collector
    // thread enumerating windows while the thread that made them waits for
    // it -- and a sent message would wait for a look at the queue that never
    // comes.
    const maker = { id: 1, name: 'maker' };
    const another = { id: 2, name: 'another' };
    const caller = { current: /** @type {unknown} */ (maker) };
    const { fns, memory, dispatched, divergences } = setup({ caller });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);

    caller.current = another;
    const before = dispatched.length;
    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 64]), 4);
    assert.equal(memory.readCString(TEXT_BUFFER, 64), 'Main', 'the caption it was made with');
    assert.equal(dispatched.length, before, 'no message reached the procedure');
    assert.ok(divergences.some(text=>text.startsWith('GetWindowText')));
});

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`GetDlgItemText, GetDlgItemInt, GetWindowText and its length ask the control itself, ${
        pointerSize * 8}-bit`, async()=>{
        // Each is WM_GETTEXT or WM_GETTEXTLENGTH sent to the control, so one that keeps its text
        // where only it knows answers: an editable combo box in its edit, a program's own class
        // anywhere. A self-extractor that asks its folder's combo box reads the folder.
        const main = { id: 1, name: 'main', state: 'running' };
        const worker = { id: 2, name: 'thread-2', state: 'running' };
        const caller = { current: /** @type {unknown} */ (main) };
        const [COMBO, OWN, EMPTY, TRANSLATED] = [0x5aa, 0x5ab, 0x5ac, 0x11400];
        let own = 0;
        const { fns, memory, dispatched, tick } = setup({ caller, heap: true, pointerSize,
            reply: message=>{
                const kept = message.hwnd === own && own !== 0;
                return kept && message.message === WM_GETTEXT
                    ? memory.guest.A.write(message.lParam, '-42 px', message.wParam)
                    : kept && message.message === 0x000e ? 6 : 1;
            } });
        const { A, W } = memory.guest;
        memory.putString(CLASS_NAME, 'MainWnd');
        memory.putU32s(CLASS_STRUCT, pointerSize === 8
            ? [3, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0x11, 0, 0x22, 0, 0x33, 0, 0, 0, CLASS_NAME, 0]
            : [3, WNDPROC, 0, 0, HINSTANCE, 0x11, 0x22, 0x33, 0, CLASS_NAME]);
        assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
        const dialog = await createWindow(fns, memory);
        memory.putString(TEXT_BUFFER, 'ComboBox');
        const combo = await createWindow(fns, memory, { className: TEXT_BUFFER,
            style: WS_CHILD | 2, parent: dialog, menu: COMBO });
        own = await createWindow(fns, memory, { style: WS_CHILD, parent: dialog, menu: OWN });

        /** What a control's text is by each way to ask it, A and W. @param {number} id */
        const read = async id=>{
            const answers = [];
            const hwnd = fns.GetDlgItem.handler([dialog, id]);
            for (const [side, text] of /** @type {const} */ ([['A', A], ['W', W]]))
            {
                for (const [name, args] of /** @type {[string, number[]][]} */ ([
                    ['GetDlgItemText', [dialog, id]], ['GetWindowText', [hwnd]]]))
                {
                    memory.bytes.fill(0x2a, TEXT_BUFFER, TEXT_BUFFER + 64);
                    const length = await (/** @type {any} */ (fns))[`${name}${side}`]
                        .handler([...args, TEXT_BUFFER, 32]);
                    answers.push([length, text.read(TEXT_BUFFER, 32)]);
                }
                answers.push(await fns[`GetWindowTextLength${side}`].handler([hwnd]));
            }
            return answers;
        };
        /** @param {string} text */
        const all = text=>[0, 1].flatMap(()=>[[text.length, text], [text.length, text],
            text.length]);

        memory.putString(TEXT_BUFFER, 'C:\\Games');
        assert.equal(await fns.SetDlgItemTextA.handler([dialog, COMBO, TEXT_BUFFER]), 1);
        assert.deepEqual(await read(COMBO), all('C:\\Games'), 'an editable combo box');
        assert.deepEqual(await read(OWN), all('-42 px'), 'a class of the program\'s');

        /** @param {number} id @param {number} signed */
        const number = async(id, signed)=>[
            await fns.GetDlgItemInt.handler([dialog, id, TRANSLATED, signed]) | 0,
            memory.u32(TRANSLATED)];
        assert.deepEqual(await number(OWN, 1), [-42, 1]);
        assert.deepEqual(await number(OWN, 0), [0, 0]);
        assert.equal(await fns.SetDlgItemInt.handler([dialog, COMBO, 17, 0]), 1);
        assert.deepEqual(await number(COMBO, 0), [17, 1]);

        // A control that is not there: an empty string where there is room for one.
        memory.bytes.fill(0x2a, TEXT_BUFFER, TEXT_BUFFER + 4);
        assert.equal(await fns.GetDlgItemTextW.handler([dialog, EMPTY, TEXT_BUFFER, 0]), 0);
        assert.equal(memory.u32(TEXT_BUFFER), 0x2a2a2a2a, 'no room, nothing written');
        assert.equal(await fns.GetDlgItemTextW.handler([dialog, EMPTY, TEXT_BUFFER, 2]), 0);
        assert.equal(memory.u32(TEXT_BUFFER), 0x2a2a0000);
        assert.equal(await fns.GetDlgItemTextA.handler([dialog, COMBO, 0, 8]), 0, 'no buffer');

        // From another thread the control's own runs its procedure, as SetDlgItemText has it.
        for (const [call, args, expected] of /** @type {const} */ ([
            ['GetDlgItemTextA', [dialog, OWN, TEXT_BUFFER, 32], 6],
            ['GetDlgItemInt', [dialog, OWN, 0, 1], -42],
        ]))
        {
            caller.current = worker;
            const told = dispatched.length;
            const answer = fns[call].handler([...args]);
            assert.ok(answer instanceof Promise, `${call}: the worker waits`);
            assert.equal(dispatched.length, told, `${call}: and nothing has run on it`);
            caller.current = main;
            fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
            const ran = dispatched.slice(told).find(m=>m.message === WM_GETTEXT);
            assert.deepEqual([ran?.hwnd, ran?.thread], [own, main], call);
            await tick();
            await tick();
            assert.equal(await answer | 0, expected, call);
        }
        assert.notEqual(combo, 0);
    });
}

test('a dialog hands its procedure WM_GETTEXT in the dialog\'s width, not the asker\'s', async()=>{
    // dialog.c test_aw_conversion_dlgproc: one that fills the buffer and answers 0 leaves an
    // asker of the other width nothing, one of its own the text.
    const template = 0x10700;
    /** @type {boolean[]} */
    const widths = [];
    const { fns, memory } = setup({ heap: true, reply: message=>{
        if (message.message !== WM_GETTEXT)
        {
            return 0;
        }
        widths.push(message.unicode === true);
        memory.guest.A.write(message.lParam, 'text', message.wParam);
        return 1;
    } });
    memory.putU32s(template, [0x80000000, 0, 0, 0x100010, 0, 0]);
    const dialog = await fns.CreateDialogIndirectParamA.handler([HINSTANCE, template, 0,
        WNDPROC, 0]);
    memory.bytes.fill(0xff, TEXT_BUFFER, TEXT_BUFFER + 8);
    assert.equal(await fns.GetWindowTextW.handler([dialog, TEXT_BUFFER, 32]), 0);
    assert.equal(memory.u32(TEXT_BUFFER), 0xffff0000);
    assert.equal(await fns.GetWindowTextA.handler([dialog, TEXT_BUFFER, 32]), 0);
    assert.equal(memory.readCString(TEXT_BUFFER, 32), 'text');
    assert.deepEqual(widths, [false, false]);
});

test('a text of ours the page cannot hold reaches a wide caller as it is', ()=>{
    // A control of the system's takes a text through the page, but a template's is wide.
    const { fns, memory } = setup({ heap: true });
    const { A, W } = memory.guest;
    W.write(TEXT_BUFFER, 'Static', 16);
    W.write(TITLE, 'Пуск', 16);
    const hwnd = fns.CreateWindowExW.handler([0, TEXT_BUFFER, TITLE, 0, 0, 0, 9, 9, 0, 0,
        HINSTANCE, 0]);
    assert.equal(fns.GetWindowTextW.handler([hwnd, TEXT_BUFFER, 32]), 4);
    assert.equal(W.read(TEXT_BUFFER, 32), 'Пуск');
    assert.equal(fns.GetWindowTextLengthW.handler([hwnd]), 4);
    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 32]), 4);
    assert.equal(A.read(TEXT_BUFFER, 32), '????');
});

test('a message loop runs until PostQuitMessage ends it', ()=>{
    const { fns, memory, queue, hwnd } = withWindow();
    queue.post({ hwnd, message: WM_USER, wParam: 0, lParam: 0 });

    assert.equal(fns.GetMessageA.handler([MSG_BUFFER, 0, 0, 0]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_USER);

    fns.PostQuitMessage.handler([3]);

    assert.equal(fns.GetMessageA.handler([MSG_BUFFER, 0, 0, 0]), 0,
        'zero is the only thing that ends a message loop');
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_QUIT);
    assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 3,
        'carrying the exit code the program chose');
});

test('a quit comes before a window\'s paint and a due timer', ()=>{
    // GetQueueStatus counts a pending quit among the posted messages (msg.c
    // test_queue_status), and those come before what is made up only when
    // nothing else waits. A window that never validates itself does not
    // keep its program from seeing the quit.
    let clock = 0;
    const { fns, memory, hwnd } = withWindow({ queueNow: ()=>clock });
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    fns.SetTimer.handler([hwnd, 1, 10, 0]);
    clock += 50;
    fns.InvalidateRect.handler([hwnd, 0, 0]);
    fns.PostQuitMessage.handler([7]);
    assert.equal(fns.GetMessageA.handler([MSG_BUFFER, 0, 0, 0]), 0);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_QUIT);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_PAINT, 'the paint after it');
});

test('GetMessageA waits for a message rather than reporting an empty queue', async()=>{
    const { fns, queue, memory, tick } = setup();

    // A message loop with nothing to do blocks. The wait is the host's, so what
    // comes back is a promise, and the bridge suspends the guest thread on it.
    const answer = /** @type {Promise<number>} */ (
        /** @type {any} */ (fns.GetMessageA.handler([MSG_BUFFER, 0, 0, 0])));
    assert.equal(typeof answer.then, 'function');

    let settled = false;
    answer.then(()=>{
        settled = true;
    });
    await tick();
    assert.equal(settled, false, 'still nothing to give it');

    queue.post({ hwnd: 0, message: 0x0401, wParam: 7, lParam: 8 });
    await tick();
    await tick();

    assert.equal(await answer, 1);
    // The message was written into the guest's buffer before the call answered,
    // which is the half a parked return value cannot carry.
    assert.equal(memory.readU32(MSG_BUFFER + 4), 0x0401);
    assert.equal(memory.readU32(MSG_BUFFER + 8), 7);
});

test('MsgWaitForMultipleObjects answers a ready handle first, then a queued message', ()=>{
    /** @type {number[][]} */
    const asked = [];
    let handleAnswer = WAIT_TIMEOUT;
    const { fns, queue } = setup({ waitForObjects: args=>{
        asked.push(args);
        return handleAnswer;
    } });

    assert.equal(fns.MsgWaitForMultipleObjects.handler([2, 0x100, 0, 0, QS_ALLINPUT]), WAIT_TIMEOUT,
        'a poll with nothing ready times out');
    assert.deepEqual(asked, [[2, 0x100, 0, 0]], 'and the handles were polled, not waited on');

    queue.post({ hwnd: 0, message: 0x0401, wParam: 0, lParam: 0 });
    assert.equal(fns.MsgWaitForMultipleObjects.handler([2, 0x100, 0, INFINITE, QS_ALLINPUT]), 2,
        'a message is reported as the index past the last handle');
    assert.equal(queue.depth(), 1, 'and left in the queue for the program to retrieve');

    handleAnswer = 1;
    assert.equal(fns.MsgWaitForMultipleObjects.handler([2, 0x100, 0, INFINITE, QS_ALLINPUT]), 1,
        'a handle that is ready wins over the message');
});

test('MsgWaitForMultipleObjects with no handles is a sleep the queue can cut short', async()=>{
    let clock = 1000;
    const { fns, queue, tick } = setup({ now: ()=>clock });

    const answer = /** @type {Promise<number>} */ (/** @type {any} */ (
        fns.MsgWaitForMultipleObjects.handler([0, 0, 0, 500, QS_ALLINPUT])));
    assert.equal(typeof answer.then, 'function', 'the thread is not stopped for good');
    await tick();
    queue.post({ hwnd: 0, message: 0x0401, wParam: 0, lParam: 0 });
    await tick();
    await tick();
    assert.equal(await answer, WAIT_OBJECT_0, 'zero handles: the message is index zero');

    queue.peek({ hwnd: null, first: 0, last: 0, remove: true });
    const expired = /** @type {Promise<number>} */ (/** @type {any} */ (
        fns.MsgWaitForMultipleObjects.handler([0, 0, 0, 500, QS_ALLINPUT])));
    await tick();
    clock += 600;
    await tick();
    await tick();
    assert.equal(await expired, WAIT_TIMEOUT, 'and the deadline is kept on the guest clock');
});

test('MsgWaitForMultipleObjects waits its time from now, not from the last credit', async()=>{
    let clock = 1000;
    const { fns, tick } = setup({ now: ()=>clock, timeNow: ()=>clock += 3 });
    let answer = 0;
    Promise.resolve(fns.MsgWaitForMultipleObjects.handler([0, 0, 0, 500, QS_ALLINPUT]))
        .then(value=>{
            answer = value;
        });
    clock = 1502;
    await tick();
    await tick();
    assert.equal(answer, 0, 'a millisecond short');
    clock = 1503;
    await tick();
    await tick();
    assert.equal(answer, WAIT_TIMEOUT);
});

test('MsgWaitForMultipleObjects wakes for input that arrived since the queue was last looked at',
    ()=>{
        // user32's message tests, step by step: a posted message ends a
        // zero-time wait for QS_POSTMESSAGE until a PeekMessage has seen it,
        // taken or not, and a new post ends it again; MWMO_INPUTAVAILABLE ends
        // it for a message already seen.
        const { fns, hwnd } = withWindow();
        const post = ()=>fns.PostMessageA.handler([hwnd, WM_USER, 0, 0]);
        /** @param {number} [inputAvailable] */
        const wait = (inputAvailable = 0)=>fns.MsgWaitForMultipleObjects.handler(
            [0, 0, 0, 0, QS_POSTMESSAGE, inputAvailable]);
        /** @param {number} remove */
        const peek = remove=>fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, remove]);

        assert.equal(wait(), WAIT_TIMEOUT);
        post();
        assert.equal(wait(), WAIT_OBJECT_0);
        assert.equal(wait(), WAIT_OBJECT_0, 'asking is not a look');
        assert.equal(peek(PM_REMOVE), 1);
        assert.equal(wait(), WAIT_TIMEOUT);
        post();
        assert.equal(wait(), WAIT_OBJECT_0);
        assert.equal(peek(PM_NOREMOVE), 1);
        assert.equal(wait(), WAIT_TIMEOUT, 'a message seen and left is no longer new');
        post();
        assert.equal(wait(), WAIT_OBJECT_0, 'a new one is');
        assert.equal(peek(PM_REMOVE), 1);
        assert.equal(peek(PM_REMOVE), 1);

        post();
        assert.equal(peek(PM_NOREMOVE), 1);
        assert.equal(wait(1), WAIT_OBJECT_0, 'MWMO_INPUTAVAILABLE: seen or not, it is there');
        assert.equal(fns.MsgWaitForMultipleObjects.handler([0, 0, 0, 0, QS_KEY]), WAIT_TIMEOUT,
            'and only the kinds the wake mask names wake it');
    });

test('MsgWaitForMultipleObjects on an event ends when a message arrives while it waits',
    async()=>{
        // As documented: the wait ends when an object is signalled or input
        // arrives. The event is polled on every turn rather than handed to
        // kernel32's wait, which would hold the thread past the message.
        const HANDLES = 0x11800;
        let ready = false;
        /** @type {number[][]} */
        const asked = [];
        const { fns, handles, memory, queue, tick } = setup({ waitForObjects: args=>{
            asked.push(args);
            if (args[3] !== 0)
            {
                return /** @type {any} */ (PARKED);
            }
            return ready ? WAIT_OBJECT_0 : WAIT_TIMEOUT;
        } });
        memory.putU32s(HANDLES, [handles.open('event', {})]);
        /** @returns {Promise<number>} */
        const waiting = ()=>/** @type {any} */ (fns.MsgWaitForMultipleObjects.handler(
            [1, HANDLES, 0, INFINITE, QS_ALLINPUT]));

        const first = waiting();
        assert.equal(typeof first.then, 'function');
        await tick();
        queue.post({ hwnd: 0, message: 0x0401, wParam: 0, lParam: 0 });
        await tick();
        assert.equal(await first, WAIT_OBJECT_0 + 1, 'the message, past the one handle');
        queue.peek({ hwnd: null, first: 0, last: 0, remove: true });

        const second = waiting();
        await tick();
        ready = true;
        await tick();
        assert.equal(await second, WAIT_OBJECT_0, 'and the event, when it is the one');
        assert.ok(asked.every(args=>args[3] === 0), 'the handles were only ever polled');

        ready = false;
        assert.equal(fns.MsgWaitForMultipleObjects.handler(
            [1, HANDLES, 0, INFINITE, QS_ALLINPUT, 0, 1]), PARKED,
        'an alertable wait is kernel32\'s, whose wait an APC can end');

        memory.putU32s(HANDLES, [handles.open('process', {})]);
        ready = false;
        assert.equal(fns.MsgWaitForMultipleObjects.handler([1, HANDLES, 0, INFINITE, QS_ALLINPUT]),
            PARKED, 'a process is kernel32\'s to wait on');
        assert.equal(asked.at(-1)?.[3], INFINITE);

        // A thread is signalled by having ended, whoever asks: polled, so a
        // message the thread sends while this one waits for it to end is
        // taken (user32's window tests, test_EnableWindow), not a deadlock.
        memory.putU32s(HANDLES, [handles.open('thread', {})]);
        const third = waiting();
        assert.equal(typeof third.then, 'function', 'held here, not by kernel32');
        await tick();
        queue.post({ hwnd: 0, message: 0x0401, wParam: 0, lParam: 0 });
        await tick();
        assert.equal(await third, WAIT_OBJECT_0 + 1);
    });

test('MsgWaitForMultipleObjects on a process waits for the thread\'s input beside it, '
    + 'which a message of its classes sets', ()=>{
    // opengl32's test_other_process_parent: the child process sends to the
    // parent's window while the parent waits for the child to end.
    const HANDLES = 0x11800;
    /** @type {any[]} */
    const held = [];
    /** @type {number[]} */
    const woken = [];
    const { fns, handles, memory, queue } = setup({
        waitForObjectsOrInput: (/** @type {number[]} */ args, /** @type {number} */ thread)=>{
            held.push([args, thread]);
            return PARKED;
        },
        inputArrived: (/** @type {number} */ thread)=>woken.push(thread),
        waitForObjects: ()=>/** @type {any} */ (WAIT_TIMEOUT),
        caller: { current: { name: 'main', id: 0x104 } },
    });
    memory.putU32s(HANDLES, [handles.open('process', {})]);
    assert.equal(fns.MsgWaitForMultipleObjects.handler([1, HANDLES, 0, 5000, QS_SENDMESSAGE]),
        PARKED);
    assert.deepEqual(held, [[[1, HANDLES, 5000], 0x104]], 'the handles and the wait, by thread');
    queue.post({ hwnd: 0, message: 0x0401, wParam: 0, lParam: 0 });
    assert.deepEqual(woken, [], 'a posted message is not one sent');
    queue.sent(0x108);
    assert.deepEqual(woken, [], 'another thread\'s');
    queue.sent(0x104);
    assert.deepEqual(woken, [0x104], 'a message sent to the thread wakes it');
    assert.equal(fns.MsgWaitForMultipleObjects.handler([1, HANDLES, 0, INFINITE, QS_ALLINPUT]),
        WAIT_OBJECT_0 + 1, 'input already there answers without a wait');
    assert.equal(fns.MsgWaitForMultipleObjects.handler([1, HANDLES, 1, INFINITE, QS_ALLINPUT]),
        WAIT_TIMEOUT, 'waiting for all and the input is kernel32\'s whole');
    assert.equal(held.length, 1);
});

test('with fWaitAll the handles and the input together end the wait, and neither alone',
    async()=>{
        // As documented for fWaitAll: complete only when every object is
        // signalled and an input event has been received -- and the objects
        // are not taken before then.
        const HANDLES = 0x11800;
        let ready = false;
        /** @type {number[][]} */
        const asked = [];
        const { fns, handles, memory, queue, tick } = setup({ waitForObjects: args=>{
            asked.push(args);
            return ready ? WAIT_OBJECT_0 : WAIT_TIMEOUT;
        } });
        memory.putU32s(HANDLES, [handles.open('event', {}), handles.open('event', {})]);

        ready = true;
        assert.equal(fns.MsgWaitForMultipleObjects.handler([2, HANDLES, 1, 0, QS_ALLINPUT]),
            WAIT_TIMEOUT, 'the handles alone');
        assert.deepEqual(asked, [], 'and they were not taken without the input');

        ready = false;
        queue.post({ hwnd: 0, message: 0x0401, wParam: 0, lParam: 0 });
        assert.equal(fns.MsgWaitForMultipleObjects.handler([2, HANDLES, 1, 0, QS_ALLINPUT]),
            WAIT_TIMEOUT, 'the input alone');
        assert.deepEqual(asked, [[2, HANDLES, 1, 0]], 'the set was asked for all at once');

        const both = /** @type {Promise<number>} */ (/** @type {any} */ (
            fns.MsgWaitForMultipleObjects.handler([2, HANDLES, 1, INFINITE, QS_ALLINPUT])));
        await tick();
        ready = true;
        await tick();
        assert.equal(await both, WAIT_OBJECT_0, 'both: the set, answered for all of it');
    });

/**
 * Retrieves and validates until the queue is empty, which runs a paint pass to
 * its end -- and is where the desktop is shown, if it was marked painted.
 *
 * @param {any} fns @param {number} hwnd
 */
function pump(fns, hwnd){
    for (let guard = 0; guard < 32; guard++)
    {
        if (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) === 0)
        {
            return;
        }
        fns.ValidateRect.handler([hwnd, 0]);
    }
    throw new Error('the queue never drained');
}

test('a window appearing paints the desktop but does not present it as a frame', ()=>{
    // The desktop colour is the window manager's own background, not a
    // picture the program drew. Presenting it handed the display a blank
    // screen as the first frame -- the frame a launcher hides its loading
    // screen on -- before the program had presented anything. The colour is
    // still painted underneath, so whatever the program draws shows over it.
    // The window has no background of its own: its WM_ERASEBKGND answers that
    // nothing was erased, as DefWindowProc does for a class with no brush.
    const WM_ERASEBKGND = 0x0014;
    const { fns, hwnd, fills, presents } = withWindow({ paint: true,
        reply: message=>(message.message === WM_ERASEBKGND ? 0 : 0x1234) });
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    pump(fns, hwnd);

    assert.equal(fills.length, 1, 'the desktop was painted once');
    assert.equal(fills[0].color, 0x808080, 'in the desktop colour');
    assert.equal(fills[0].quiet, true, 'through the paint that does not present');
    assert.deepEqual(presents, [], 'and was not presented as a frame');
});

test('what is drawn outside a paint stirs the queues: the next look shows it', ()=>{
    // The guest answers a look at a resting queue by itself, and the look is
    // what shows the desktop once something was drawn.
    const { fns, hwnd, presents, queue } = withWindow({ paint: true });
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    pump(fns, hwnd);
    /** @type {(number | null)[]} */
    const stirs = [];
    queue.whenStirred(thread=>stirs.push(thread));
    presents.length = 0;
    fns.ReleaseDC.handler([hwnd, fns.GetDC.handler([hwnd])]);
    assert.ok(stirs.includes(null), 'every queue');
    assert.deepEqual(presents, [], 'drawn, not shown yet');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, 0]), 0);
    assert.equal(presents.length, 1);
});

test('ShowWindow erases the window, and its children only through clipping parents', ()=>{
    // Windows XP's SetWindowPos paints a window it shows -- WM_NCPAINT, then
    // WM_ERASEBKGND -- before it returns, and the client waits for WM_PAINT.
    // A setup that shows a dialog and goes to work without looking at its
    // queue has the dialog on the screen rather than the page that was there.
    // Its children go with it only through a parent that clips them; inside
    // one that does not they wait for the parent's WM_PAINT and are erased in
    // their own BeginPaint (server window.c get_window_update_flags) -- a
    // skin that calls BeginPaint from a control's WM_ERASEBKGND would
    // otherwise validate the control before its WM_PAINT drew its face.
    const WM_ERASEBKGND = 0x0014;
    const WS_CLIPCHILDREN = 0x02000000;
    for (const clips of [false, true])
    {
        const { fns, memory, hwnd, dispatched } = withWindow({ paint: true, reply: ()=>1,
            style: clips ? WS_CLIPCHILDREN : 0 });
        const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd,
            x: 0, y: 0, width: 20, height: 10 });
        dispatched.length = 0;
        fns.ShowWindow.handler([hwnd, SW_SHOW]);
        const painting = dispatched.filter(entry=>[WM_NCPAINT, WM_ERASEBKGND, WM_PAINT]
            .includes(entry.message)).map(entry=>[entry.hwnd, entry.message]);
        assert.deepEqual(painting, [[hwnd, WM_NCPAINT], [hwnd, WM_ERASEBKGND],
            ...(clips ? [[child, WM_NCPAINT], [child, WM_ERASEBKGND]] : [])],
        clips ? 'a clipping parent takes its child along' : 'the child waits for its WM_PAINT');
        assert.equal(fns.GetUpdateRect.handler([hwnd, 0, 0]), 1, 'its client is still to paint');
        assert.equal(fns.GetUpdateRect.handler([child, 0, 0]), 1, 'and so is the child');
    }
});

test('a window that is not on the screen draws nowhere, and a child of one neither', ()=>{
    // Its visible region is empty: what it paints before it is shown -- a
    // dialog's control painting during WM_INITDIALOG, before the dialog is
    // moved into place and shown -- must not be left on the desktop where
    // the window stood, to show beside it once it has moved.
    const { fns, hwnd, clips } = withWindow({ paint: true });
    fns.ReleaseDC.handler([hwnd, fns.GetDC.handler([hwnd])]);
    assert.deepEqual(clips.at(-1), [], 'hidden, its context covers nothing');
    const child = fns.CreateWindowExA.handler([0, CLASS_NAME, TITLE, WS_CHILD | WS_VISIBLE,
        0, 0, 20, 10, hwnd, 1, HINSTANCE, 0]);
    fns.ReleaseDC.handler([child, fns.GetDC.handler([child])]);
    assert.deepEqual(clips.at(-1), [], 'nor does a visible child\'s inside it');

    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    fns.ReleaseDC.handler([child, fns.GetDC.handler([child])]);
    assert.deepEqual(clips.at(-1), [{ left: 0, top: 0, right: 20, bottom: 10 }],
        'shown, the child draws in its own area');
});

test('uncovering the desktop presents it, because a window no longer covers it', ()=>{
    // The other direction, and it is not the same case: something the program
    // had on the screen left a hole, and the desktop showing through that hole
    // is a picture worth a frame.
    let clock = 0;
    const { fns, memory, presents } = setup({ paint: true, queueNow: ()=>clock });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    pump(fns, hwnd);
    fns.ShowWindow.handler([hwnd, SW_HIDE]);
    clock += 1000;
    pump(fns, hwnd);

    assert.ok(presents.length >= 1, 'the desktop under the closed window is shown');
});

test('a window that goes paints nothing: the desktop and the windows under it keep their pixels',
    ()=>{
    // A wizard destroys the page inside its frame and makes the next one: the
    // frame, which paints no background of its own, keeps the old page's
    // pixels until the new page paints over them. A top-level window that
    // goes uncovers the desktop and the windows under it, each on a surface
    // of its own: nothing is painted, the screen is composed without it.
        let clock = 0;
        const { fns, memory, fills } = setup({ paint: true, queueNow: ()=>clock });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const hwnd = createWindow(fns, memory);
        const drain = ()=>{
            while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
            {
                fns.ValidateRect.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0]);
            }
        };
        fns.ShowWindow.handler([hwnd, SW_SHOW]);
        drain();
        const page = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd,
            x: 0, y: 0, width: 100, height: 50 });
        drain();
        const DESKTOP = 0x808080;
        const desktop = ()=>fills.filter(fill=>fill.color === DESKTOP && !fill.quiet)
            .map(fill=>fill.rect);
        fills.length = 0;
        fns.DestroyWindow.handler([page]);
        clock += 1000;
        drain();
        assert.deepEqual(desktop(), [], 'the page was inside its frame');

        // Over the first window, from (200, 100) to (500, 300); the first spans
        // (10, 20) to (310, 220).
        const over = createWindow(fns, memory, { x: 200, y: 100, width: 300, height: 200 });
        fns.ShowWindow.handler([over, SW_SHOW]);
        drain();
        fills.length = 0;
        fns.ShowWindow.handler([over, SW_HIDE]);
        clock += 1000;
        drain();
        assert.deepEqual(desktop(), [], 'nothing beside and below the window it covered');
        assert.equal(fns.GetUpdateRect.handler([hwnd, 0, 0]), 0, 'nor the window it covered');

        fills.length = 0;
        fns.ShowWindow.handler([hwnd, SW_HIDE]);
        clock += 1000;
        drain();
        assert.deepEqual(desktop(), [], 'nor where the last one was');
    });

/**
 * Takes every paint the queue hands out, validating each, and answers the
 * windows in the order they were handed out.
 *
 * @param {any} fns @param {any} memory
 */
function paintsInOrder(fns, memory){
    /** @type {number[]} */
    const order = [];
    for (let guard = 0; guard < 32; guard++)
    {
        if (fns.PeekMessageA.handler([MSG_BUFFER, 0, WM_PAINT, WM_PAINT, PM_REMOVE]) === 0)
        {
            return order;
        }
        const hwnd = memory.u32(MSG_BUFFER + MSG.hwnd);
        order.push(hwnd);
        fns.ValidateRect.handler([hwnd, 0]);
    }
    throw new Error('the paints never ran out');
}

test('a window being destroyed, and its children, are given no paint', ()=>{
    // DestroyWindow hides the window before WM_DESTROY, and a hidden window
    // owes no WM_PAINT. A framework that pumps its queue from WM_DESTROY was
    // handed one for a child already past WM_NCDESTROY; BeginPaint there
    // fails, and MFC's CPaintDC threw on it, ending the thread.
    /** @type {{ parent: number, child: number }} */
    const handles = { parent: 0, child: 0 };
    /** @type {number[][]} */
    const seen = [];
    const { fns, memory } = setup({ reply: message=>{
        if (message.message === WM_DESTROY && message.hwnd === handles.parent)
        {
            seen.push(paintsInOrder(fns, memory));
        }
        return 0;
    } });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    handles.parent = createWindow(fns, memory, { style: WS_VISIBLE });
    handles.child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE,
        parent: handles.parent, x: 10, y: 10, width: 20, height: 10 });
    paintsInOrder(fns, memory);
    fns.InvalidateRect.handler([handles.child, 0, 1]);
    fns.InvalidateRect.handler([handles.parent, 0, 1]);

    fns.DestroyWindow.handler([handles.parent]);
    assert.deepEqual(seen, [[]], 'nothing to paint from inside WM_DESTROY');
});

test('an area a child is to erase is the child\'s alone: its parent is not invalidated', ()=>{
    // user32's msg.c test_paint_messages: RedrawWindow(hchild, ...,
    // RDW_INVALIDATE | RDW_FRAME | RDW_ERASE) then UPDATENOW on the parent
    // sends WM_NCPAINT, WM_ERASEBKGND and WM_PAINT to the child only
    // (WmChildPaintNc); the parent's update region stays empty.
    const { fns, memory } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const parent = createWindow(fns, memory, { style: WS_VISIBLE });
    const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent,
        x: 40, y: 30, width: 20, height: 10 });
    paintsInOrder(fns, memory);

    fns.InvalidateRect.handler([child, 0, 1]);
    assert.equal(fns.GetUpdateRect.handler([parent, 0, 0]), 0, 'nothing for the parent');
    assert.deepEqual(paintsInOrder(fns, memory), [child], 'the child alone');

    fns.InvalidateRect.handler([child, 0, 0]);
    assert.equal(fns.GetUpdateRect.handler([parent, 0, 0]), 0);
    paintsInOrder(fns, memory);
});

test('a parent that clips its children, or one in the middle of painting, is not asked', ()=>{
    const WS_CLIPCHILDREN = 0x02000000;
    const PAINT = 0x11800;
    /** @type {{ parent: number, child: number }} */
    const handles = { parent: 0, child: 0 };
    const { fns, memory } = setup({ reply: message=>{
        // The parent's procedure invalidates its child while it paints, as
        // a program updating a label from WM_PAINT does.
        if (message.message === WM_PAINT && message.hwnd === handles.parent)
        {
            fns.BeginPaint.handler([handles.parent, PAINT]);
            fns.InvalidateRect.handler([handles.child, 0, 1]);
            fns.EndPaint.handler([handles.parent, PAINT]);
        }
        return 0;
    } });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    handles.parent = createWindow(fns, memory, { style: WS_VISIBLE });
    handles.child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE,
        parent: handles.parent, x: 40, y: 30, width: 20, height: 10 });
    fns.PeekMessageA.handler([MSG_BUFFER, handles.parent, WM_PAINT, WM_PAINT, PM_REMOVE]);
    fns.DispatchMessageA.handler([MSG_BUFFER]);
    assert.equal(fns.GetUpdateRect.handler([handles.parent, 0, 0]), 0,
        'a parent that was painting is not asked again: no repaint for ever');
    assert.equal(fns.GetUpdateRect.handler([handles.child, 0, 0]), 1, 'the child paints after it');
    paintsInOrder(fns, memory);

    const clipping = createWindow(fns, memory, { style: WS_VISIBLE | WS_CLIPCHILDREN });
    const inside = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: clipping,
        x: 0, y: 0, width: 20, height: 10 });
    paintsInOrder(fns, memory);
    fns.InvalidateRect.handler([inside, 0, 1]);
    assert.equal(fns.GetUpdateRect.handler([clipping, 0, 0]), 0,
        'its painting cannot reach under the child');
});

test('UpdateWindow on a child paints the child alone, and validates the parent under it',
    ()=>{
        // msg.c test_paint_messages: "RDW_UPDATENOW on child without
        // WS_CLIPCHILDREN will validate corresponding parent area" -- the
        // child is sent WM_PAINT (WmInvalidateErasePaint2), the parent is not,
        // and what the parent had to paint under the child is taken out.
        const RECT_IN = 0x11400;
        const { fns, memory, dispatched } = setup();
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const parent = createWindow(fns, memory, { style: WS_VISIBLE });
        const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent,
            x: 10, y: 10, width: 100, height: 100 });
        paintsInOrder(fns, memory);
        memory.putU32s(RECT_IN, [0, 0, 50, 50]);
        // RDW_INVALIDATE | RDW_ERASE | RDW_FRAME on the parent reaches the
        // child, the parent not clipping it.
        fns.RedrawWindow.handler([parent, RECT_IN, 0, 0x1 | 0x4 | 0x400]);
        dispatched.length = 0;
        assert.equal(fns.UpdateWindow.handler([child]), 1);
        assert.deepEqual(dispatched.filter(message=>message.message === WM_PAINT)
            .map(message=>message.hwnd), [child]);
        assert.equal(fns.GetUpdateRect.handler([parent, RECT_BUFFER, 0]), 1,
            'the part beside the child is still to paint');
        assert.deepEqual([0, 4, 8, 12].map(at=>memory.u32(RECT_BUFFER + at)), [0, 0, 50, 50],
            'an L, whose rectangle is the one invalidated');
        memory.putU32s(RECT_IN, [20, 20, 30, 30]);
        fns.ValidateRect.handler([parent, 0]);
        fns.RedrawWindow.handler([parent, RECT_IN, 0, 0x1 | 0x4 | 0x400]);
        fns.UpdateWindow.handler([child]);
        assert.equal(fns.GetUpdateRect.handler([parent, 0, 0]), 0,
            'all under the child: nothing left');
    });

test('UpdateWindow paints the window and then its children, as RDW_UPDATENOW | RDW_ALLCHILDREN',
    ()=>{
        // A dialog shown and updated before a job that never pumps has its
        // controls drawn, not only itself.
        const { fns, memory, dispatched } = setup();
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const parent = createWindow(fns, memory, { style: WS_VISIBLE });
        const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent,
            x: 0, y: 0, width: 20, height: 10 });
        dispatched.length = 0;
        assert.equal(fns.UpdateWindow.handler([parent]), 1);
        assert.deepEqual(dispatched.filter(message=>message.message === WM_PAINT)
            .map(message=>message.hwnd), [parent, child]);
    });

test('a window shaped to an empty region takes none of the screen, and the desktop shows there',
    ()=>{
        // SetWindowRgn: "the system does not display any portion of a window
        // that lies outside of the window region". A visible full-screen
        // window shaped to nothing covered the whole screen here, and took
        // its clicks. The screen is composed of each window's shape, so
        // nothing is painted for the desktop to show there.
        let clock = 0;
        const EMPTY = 0x5000;
        const nothing = { left: 0, top: 0, right: 0, bottom: 0 };
        const { fns, memory, fills } = setup({ paint: true, queueNow: ()=>clock,
            regionBox: region=>(region === EMPTY ? nothing : null) });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const WS_POPUP = 0x80000000;
        const drain = ()=>{
            while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
            {
                fns.ValidateRect.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0]);
            }
        };
        const desktop = ()=>fills.filter(fill=>fill.color === 0x808080 && !fill.quiet)
            .map(fill=>fill.rect);
        const back = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
            x: 0, y: 0, width: 640, height: 480 });
        drain();
        fills.length = 0;

        assert.equal(fns.SetWindowRgn.handler([back, EMPTY, 1]), 1);
        clock += 1000;
        drain();
        assert.deepEqual(desktop(), [], 'nothing painted: the screen is composed of its shape');

        const page = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
            x: 200, y: 100, width: 300, height: 200 });
        drain();
        fills.length = 0;
        fns.ShowWindow.handler([page, SW_HIDE]);
        clock += 1000;
        drain();
        assert.deepEqual(desktop(), [], 'nor for a page that goes over it');

        assert.equal(fns.WindowFromPoint.handler([300, 200]), 0, 'a point over it is not on it');
        fns.GetWindowRect.handler([back, RECT_BUFFER]);
        assert.deepEqual([0, 4, 8, 12].map(at=>memory.u32(RECT_BUFFER + at)), [0, 0, 640, 480],
            'its rectangle is what it was');

        const other = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
            x: 700, y: 0, width: 100, height: 100 });
        drain();
        fills.length = 0;
        fns.SetWindowRgn.handler([other, EMPTY, 0]);
        clock += 1000;
        drain();
        assert.deepEqual(desktop(), [], 'nor when it is not redrawn');
    });

test('a window shaped by a region of many rectangles shows, covers and is hit only there',
    ()=>{
        // A launcher cuts its region out of a picture around the picture's
        // transparent colour. Only the rectangle around the region was kept:
        // the window showed whole, the transparent colour with it, and took
        // the clicks and the screen of its corners.
        let clock = 0;
        const SHAPE = 0x5000;
        const shape = { left: 0, top: 0, right: 200, bottom: 100, rects: [
            { left: 0, top: 0, right: 200, bottom: 50 },
            { left: 0, top: 50, right: 100, bottom: 100 }] };
        const { fns, memory, fills } = setup({ paint: true, queueNow: ()=>clock,
            regionBox: region=>(region === SHAPE ? shape : null) });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const WS_POPUP = 0x80000000;
        const drain = ()=>{
            while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
            {
                fns.ValidateRect.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0]);
            }
        };
        const desktop = ()=>fills.filter(fill=>fill.color === 0x808080 && !fill.quiet)
            .map(fill=>fill.rect);
        const launcher = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
            x: 0, y: 0, width: 200, height: 100 });
        drain();
        fills.length = 0;

        assert.equal(fns.SetWindowRgn.handler([launcher, SHAPE, 1]), 1);
        clock += 1000;
        drain();
        assert.deepEqual(desktop(), [], 'nothing painted: the screen is composed of its shape');
        assert.equal(fns.WindowFromPoint.handler([150, 75]), 0,
            'the corner its region leaves out is not on it');
        assert.equal(fns.WindowFromPoint.handler([50, 75]), launcher, 'its shape is');
        assert.equal(fns.WindowFromPoint.handler([150, 25]), launcher);
    });

test('a page hidden or destroyed inside a window has it erased before it returns; one over it,'
    + ' nothing', ()=>{
    // XP's synchronous paint: the windows a hide or a destroy uncovers are
    // framed and erased at once when they are the caller's, their client
    // left to WM_PAINT. A setup that closes a page and copies files
    // without looking at its queue shows its window's background where
    // the page was, not the page. A top-level window over another
    // uncovers nothing: the one under it kept its own pixels.
    const WM_ERASEBKGND = 0x0014;
    const WS_POPUP = 0x80000000;
    const { fns, memory, dispatched } = setup({ paint: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const drain = ()=>{
        while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
        {
            fns.ValidateRect.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0]);
        }
    };
    const under = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
        x: 0, y: 0, width: 300, height: 200 });
    const page = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
        x: 50, y: 50, width: 100, height: 50 });
    const other = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
        x: 50, y: 120, width: 100, height: 50 });
    drain();
    /** @param {number} hwnd */
    const erased = hwnd=>dispatched.filter(message=>message.hwnd === hwnd
            && message.message === WM_ERASEBKGND).length;

    dispatched.length = 0;
    fns.ShowWindow.handler([page, SW_HIDE]);
    assert.equal(erased(under), 0, 'a window over it: nothing under it erased');
    assert.equal(fns.GetUpdateRect.handler([under, 0, 0]), 0, 'nor left to paint');
    drain();

    const inside = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: under,
        x: 50, y: 50, width: 100, height: 50 });
    const second = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: under,
        x: 50, y: 120, width: 100, height: 50 });
    drain();
    dispatched.length = 0;
    fns.ShowWindow.handler([inside, SW_HIDE]);
    assert.equal(erased(under), 1, 'a page inside it: erased before the call returned');
    assert.equal(fns.GetUpdateRect.handler([under, 0, 0]), 1, 'its client is still to paint');
    drain();

    dispatched.length = 0;
    fns.DestroyWindow.handler([second]);
    assert.equal(erased(under), 1, 'and the same for a page destroyed');
    fns.DestroyWindow.handler([other]);
});

test('a child invalidating itself marks no sibling, beneath it or over it', ()=>{
    // An update region is one window's (msg.c test_paint_messages,
    // WmChildPaintNc: only the invalidated child is sent anything). The
    // panel under a check box keeps its pixels: the check box's context is
    // its own, and repaints nothing of the panel's.
    const WS_POPUP = 0x80000000;
    const { fns, memory } = setup({ paint: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const page = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
        x: 0, y: 0, width: 400, height: 300 });
    const panel = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: page,
        x: 100, y: 0, width: 300, height: 300 });
    const label = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: page,
        x: 110, y: 20, width: 200, height: 20 });
    const box = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: page,
        x: 110, y: 120, width: 200, height: 20 });
    while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
    {
        fns.ValidateRect.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0]);
    }

    fns.InvalidateRect.handler([box, 0, 1]);
    assert.equal(fns.GetUpdateRect.handler([panel, 0, 0]), 0, 'the panel beneath it');
    assert.equal(fns.GetUpdateRect.handler([label, 0, 0]), 0, 'a label beside it');
    assert.equal(fns.GetUpdateRect.handler([page, 0, 0]), 0, 'the parent');
    assert.equal(fns.GetUpdateRect.handler([box, 0, 0]), 1, 'the check box itself');
});

/** @param {any[]} area */
const areaOf = area=>area.reduce((sum, piece)=>sum
    + Math.max(0, piece.right - piece.left) * Math.max(0, piece.bottom - piece.top), 0);

/**
 * Whether two lists of rectangles cover the same pixels, however they are
 * cut into pieces.
 *
 * @param {any[]} a @param {any[]} b
 */
const sameArea = (a, b)=>areaOf(a) === areaOf(b) && areaOf(intersectAreas(a, b)) === areaOf(a);

/**
 * A window's update region, read as the clip BeginPaint gives its context --
 * the region, in client coordinates, where the window is seen -- and then
 * painted, which validates it.
 *
 * @param {{ fns: any, clips: any[] }} context @param {number} hwnd
 */
function updateRegion({ fns, clips }, hwnd){
    const PAINT = 0x11800;
    fns.BeginPaint.handler([hwnd, PAINT]);
    const region = clips.at(-1);
    fns.EndPaint.handler([hwnd, PAINT]);
    return region;
}

/** @param {any} context @param {number} hwnd @returns {number[] | null} */
function updateRect({ fns, memory }, hwnd){
    return fns.GetUpdateRect.handler([hwnd, RECT_BUFFER, 0]) === 0 ? null
        : [0, 4, 8, 12].map(at=>memory.u32(RECT_BUFFER + at) | 0);
}

/** @param {any} context Every paint the queue holds taken, each validated. */
function drainPaints({ fns, memory }){
    while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
    {
        fns.RedrawWindow.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0, 0, 0x8 | 0x40]);
    }
}

/**
 * The paint tests' windows, of a class with no CS_HREDRAW or CS_VREDRAW
 * unless `classStyle` says otherwise.
 *
 * @param {{ classStyle?: number }} [options]
 */
function paintWorld({ classStyle = 0 } = {}){
    /** @type {Map<number, any>} */
    const regions = new Map();
    const context = setup({ paint: true, reply: message=>(message.message === 0x0014 ? 1 : 0),
        setRegion: (region, rect)=>{
            regions.set(region, rect);
            return true;
        } });
    putClass(context.memory);
    context.memory.putU32s(CLASS_STRUCT, [classStyle]);
    context.fns.RegisterClassA.handler([CLASS_STRUCT]);
    return { ...context, regions };
}

const WS_POPUP_STYLE = 0x80000000;

test('a window invalidated marks no window over it, and is erased only when asked', ()=>{
    // An update region is the window's own (msg.c test_paint_messages); a
    // popup over it is neither repainted after it nor cut out of it: each
    // top-level window has a surface of its own, as with the desktop window
    // manager, and the screen is composed of them.
    const context = paintWorld();
    const { fns, dispatched } = context;
    const below = createWindow(fns, context.memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 0, y: 0, width: 300, height: 200 });
    const above = createWindow(fns, context.memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 100, y: 50, width: 100, height: 100 });
    drainPaints(context);

    fns.InvalidateRect.handler([below, 0, 0]);
    assert.equal(updateRect(context, above), null, 'nothing for the window over it');
    dispatched.length = 0;
    assert.ok(sameArea(updateRegion(context, below), [
        { left: 0, top: 0, right: 300, bottom: 200 },
    ]), 'it paints all of itself, under the popup too');
    assert.equal(dispatched.filter(message=>message.message === 0x0014).length, 0,
        'bErase FALSE: no WM_ERASEBKGND');

    fns.InvalidateRect.handler([below, 0, 1]);
    dispatched.length = 0;
    updateRegion(context, below);
    assert.equal(dispatched.filter(message=>message.message === 0x0014).length, 1);
    assert.equal(updateRect(context, above), null);
});

test('RedrawWindow reaches children by WS_CLIPCHILDREN, RDW_ALLCHILDREN and RDW_NOCHILDREN',
    ()=>{
        // msg.c test_paint_messages, with a WS_BORDER child at (10, 10): the
        // parent's {0,0,50,50} is the child's {0,0,39,39}, its client starting
        // a pixel in; WS_CLIPCHILDREN keeps it from the child unless
        // RDW_ALLCHILDREN, and RDW_NOCHILDREN keeps it from the child always.
        const WS_BORDER = 0x00800000;
        const WS_CLIPCHILDREN = 0x02000000;
        const RDW_INVALIDATE = 0x1;
        const RDW_ERASE = 0x4;
        const RDW_VALIDATE = 0x8;
        const RDW_NOCHILDREN = 0x40;
        const RDW_ALLCHILDREN = 0x80;
        const RDW_FRAME = 0x400;
        const RECT_IN = 0x11400;
        const context = paintWorld();
        const { fns, memory } = context;
        const parent = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
            x: 100, y: 100, width: 200, height: 200 });
        const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE | WS_BORDER,
            parent, x: 10, y: 10, width: 100, height: 100 });
        drainPaints(context);
        memory.putU32s(RECT_IN, [0, 0, 50, 50]);
        /** @param {number} flags */
        const redraw = flags=>fns.RedrawWindow.handler([parent, RECT_IN, 0, flags]);

        redraw(RDW_INVALIDATE | RDW_ERASE | RDW_FRAME);
        assert.deepEqual(updateRect(context, parent), [0, 0, 50, 50]);
        assert.deepEqual(updateRect(context, child), [0, 0, 39, 39]);
        redraw(RDW_VALIDATE);
        assert.equal(updateRect(context, child), null, 'validated with it');
        assert.equal(updateRect(context, parent), null);

        redraw(RDW_INVALIDATE | RDW_ERASE | RDW_NOCHILDREN);
        assert.equal(updateRect(context, child), null, 'RDW_NOCHILDREN');
        drainPaints(context);

        fns.SetWindowLongA.handler([parent, -16, WS_POPUP_STYLE | WS_VISIBLE | WS_CLIPCHILDREN]);
        drainPaints(context);
        redraw(RDW_INVALIDATE | RDW_ERASE);
        assert.deepEqual(updateRect(context, parent), [0, 0, 50, 50]);
        assert.equal(updateRect(context, child), null, 'a parent that clips its children');
        redraw(RDW_INVALIDATE | RDW_ALLCHILDREN);
        assert.deepEqual(updateRect(context, child), [0, 0, 39, 39], 'RDW_ALLCHILDREN');
    });

test('the update region is the union of what was invalidated, less what was validated', ()=>{
    // msg.c test_paint_messages: {0,0,100,100} less {0,0,50,100} is
    // {50,0,100,100}; a region is cropped to the client area; a rectangle
    // with its corners swapped is put the right way round; an empty one is
    // nothing.
    const RECT_IN = 0x11400;
    const context = paintWorld();
    const { fns, memory } = context;
    const hwnd = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 0, y: 0, width: 300, height: 200 });
    drainPaints(context);
    /** @param {number[]} rect */
    const put = rect=>{
        memory.putU32s(RECT_IN, rect.map(value=>value >>> 0));
        return RECT_IN;
    };

    fns.InvalidateRect.handler([hwnd, put([0, 0, 100, 100]), 0]);
    fns.ValidateRect.handler([hwnd, put([0, 0, 50, 100])]);
    assert.deepEqual(updateRect(context, hwnd), [50, 0, 100, 100]);
    fns.ValidateRect.handler([hwnd, put([50, 0, 100, 100])]);
    assert.equal(updateRect(context, hwnd), null, 'everything valid');

    fns.InvalidateRect.handler([hwnd, put([0, 0, 10, 10]), 0]);
    fns.InvalidateRect.handler([hwnd, put([200, 150, 210, 160]), 0]);
    assert.deepEqual(updateRect(context, hwnd), [0, 0, 210, 160], 'the rectangle around both');
    fns.ValidateRect.handler([hwnd, put([0, 0, 10, 10])]);
    assert.deepEqual(updateRect(context, hwnd), [200, 150, 210, 160],
        'the other corner, not the span between');
    fns.InvalidateRect.handler([hwnd, put([0, 0, 10, 10]), 0]);
    assert.ok(sameArea(updateRegion(context, hwnd), [
        { left: 0, top: 0, right: 10, bottom: 10 },
        { left: 200, top: 150, right: 210, bottom: 160 },
    ]), 'BeginPaint clips to the two corners');

    fns.InvalidateRect.handler([hwnd, put([-50, -50, 1000, 1000]), 0]);
    assert.deepEqual(updateRect(context, hwnd), [0, 0, 300, 200], 'cropped to the client area');
    fns.ValidateRect.handler([hwnd, 0]);
    fns.InvalidateRect.handler([hwnd, put([21, 12, 7, 30]), 0]);
    assert.deepEqual(updateRect(context, hwnd), [7, 12, 21, 30]);
    fns.ValidateRect.handler([hwnd, 0]);
    fns.InvalidateRect.handler([hwnd, put([10, 10, 10, 15]), 0]);
    assert.equal(updateRect(context, hwnd), null, 'an empty rectangle');
});

test('GetUpdateRgn fills in the update region, piece by piece', ()=>{
    const REGION = 0x7000;
    const COMPLEXREGION = 3;
    const NULLREGION = 1;
    const RECT_IN = 0x11400;
    const context = paintWorld();
    const { fns, memory, regions } = context;
    const hwnd = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 0, y: 0, width: 300, height: 200 });
    drainPaints(context);
    assert.equal(fns.GetUpdateRgn.handler([hwnd, REGION, 0]), NULLREGION);
    memory.putU32s(RECT_IN, [10, 10, 20, 20]);
    fns.InvalidateRect.handler([hwnd, RECT_IN, 0]);
    memory.putU32s(RECT_IN, [30, 30, 40, 40]);
    fns.InvalidateRect.handler([hwnd, RECT_IN, 0]);
    assert.equal(fns.GetUpdateRgn.handler([hwnd, REGION, 0]), COMPLEXREGION);
    assert.deepEqual(regions.get(REGION), [{ left: 10, top: 10, right: 20, bottom: 20 },
        { left: 30, top: 30, right: 40, bottom: 40 }]);
});

test('a top-level window moved or hidden over another exposes nothing, and owes nothing', ()=>{
    // Each top-level window has a surface of its own, as with the desktop
    // window manager: the one beneath kept its pixels where the moved one
    // was, the moved one took its own along, and the screen is composed
    // again. (msg.c test_swp_paint_regions has a child's parent invalidated
    // where the child was: inside one window, that still holds.)
    const SWP_NOSIZE = 0x1;
    const SWP_NOZORDER = 0x4;
    const SWP_NOACTIVATE = 0x10;
    const context = paintWorld();
    const { fns, memory } = context;
    const below = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 0, y: 0, width: 400, height: 300 });
    const moving = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 50, y: 50, width: 100, height: 100 });
    drainPaints(context);
    fns.SetWindowPos.handler([moving, 0, 60, 50, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE]);
    assert.equal(updateRect(context, below), null, 'nothing beneath');
    assert.equal(updateRect(context, moving), null, 'its pixels came with it');
    drainPaints(context);

    const over = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 140, y: 140, width: 30, height: 30 });
    drainPaints(context);
    fns.ShowWindow.handler([moving, SW_HIDE]);
    assert.equal(updateRect(context, over), null, 'the window over it');
    assert.equal(updateRect(context, below), null, 'nor the one beneath');
});

test('SWP_NOREDRAW marks nothing: the program redraws what it asks for', ()=>{
    // "Does not redraw changes ... applies to the client area, the nonclient
    // area, and any part of the parent window uncovered" (SetWindowPos).
    const SWP_NOSIZE = 0x1;
    const SWP_NOZORDER = 0x4;
    const SWP_NOREDRAW = 0x8;
    const SWP_NOACTIVATE = 0x10;
    const context = paintWorld();
    const { fns, memory } = context;
    const below = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 0, y: 0, width: 400, height: 300 });
    const moving = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 50, y: 50, width: 100, height: 100 });
    drainPaints(context);
    fns.SetWindowPos.handler([moving, 0, 60, 60, 0, 0,
        SWP_NOSIZE | SWP_NOZORDER | SWP_NOREDRAW | SWP_NOACTIVATE]);
    assert.equal(updateRect(context, below), null);
    assert.equal(updateRect(context, moving), null);
});

test('a size change repaints the whole client only in a direction CS_HREDRAW or CS_VREDRAW names',
    ()=>{
        // msg.c test_hvredraw: the update region is the new client area less
        // the old, both from the client's corner -- moved and sized at once
        // too, the bits going along -- or all of it when the class asks for
        // a redraw in the direction that changed.
        const CS_VREDRAW = 0x1;
        const CS_HREDRAW = 0x2;
        const SWP_NOZORDER = 0x4;
        const SWP_NOACTIVATE = 0x10;
        /** @param {number} classStyle @param {number[]} change */
        const after = (classStyle, [dx, dy, dw, dh])=>{
            const context = paintWorld({ classStyle });
            const { fns, memory } = context;
            const hwnd = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
                x: 100, y: 100, width: 150, height: 150 });
            drainPaints(context);
            fns.SetWindowPos.handler([hwnd, 0, 100 + dx, 100 + dy, 150 + dw, 150 + dh,
                SWP_NOZORDER | SWP_NOACTIVATE]);
            return updateRegion(context, hwnd);
        };
        const whole = (/** @type {number} */ w, /** @type {number} */ h)=>[
            { left: 0, top: 0, right: w, bottom: h }];
        assert.ok(sameArea(after(0, [0, 0, 5, 0]),
            [{ left: 150, top: 0, right: 155, bottom: 150 }]));
        assert.ok(sameArea(after(0, [0, 0, 0, 5]),
            [{ left: 0, top: 150, right: 150, bottom: 155 }]));
        assert.ok(sameArea(after(0, [0, 0, -5, -5]), []), 'shrunk: nothing new');
        assert.ok(sameArea(after(0, [-5, -5, 5, 5]), [
            { left: 150, top: 0, right: 155, bottom: 155 },
            { left: 0, top: 150, right: 150, bottom: 155 },
        ]), 'moved and sized: the bits went along');
        assert.ok(sameArea(after(CS_HREDRAW, [0, 0, 0, 5]),
            [{ left: 0, top: 150, right: 150, bottom: 155 }]), 'CS_HREDRAW, only taller');
        assert.ok(sameArea(after(CS_HREDRAW, [0, 0, 5, 0]), whole(155, 150)));
        assert.ok(sameArea(after(CS_VREDRAW, [0, 0, 0, 5]), whole(150, 155)));
        assert.ok(sameArea(after(CS_VREDRAW | CS_HREDRAW, [-5, -5, 5, 5]), whole(155, 155)));
    });

test('a child shown, or moved, marks its parent as msg.c test_swp_paint_regions has it', ()=>{
    // test_swp_paint_region_on_show: a child shown has its client area to
    // paint, and its parent the child's rectangle. test_swp_paint_regions:
    // a child moved by -20 leaves its parent the old rectangle less the new,
    // and owes nothing itself.
    const WS_BORDER = 0x00800000;
    const SWP_NOSIZE = 0x1;
    const SWP_NOMOVE = 0x2;
    const SWP_NOZORDER = 0x4;
    const SWP_NOACTIVATE = 0x10;
    const SWP_SHOWWINDOW = 0x40;
    const context = paintWorld();
    const { fns, memory } = context;
    const parent = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 80, y: 80, width: 200, height: 200 });
    const child = createWindow(fns, memory, { style: WS_CHILD | WS_BORDER, parent,
        x: 10, y: 10, width: 90, height: 90 });
    drainPaints(context);
    fns.SetWindowPos.handler([child, 0, 0, 0, 0, 0,
        SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSIZE | SWP_NOMOVE]);
    assert.deepEqual(updateRect(context, parent), [10, 10, 100, 100]);
    assert.deepEqual(updateRect(context, child), [0, 0, 88, 88]);
    drainPaints(context);

    fns.SetWindowPos.handler([child, 0, -10, -10, 90, 90, SWP_NOACTIVATE | SWP_NOZORDER]);
    assert.ok(sameArea(updateRegion(context, parent), [
        { left: 80, top: 10, right: 100, bottom: 100 },
        { left: 10, top: 80, right: 80, bottom: 100 },
    ]), 'the old rectangle less the new');
    assert.equal(updateRect(context, child), null);
});

test('a window brought to the top paints nothing: what the windows over it hid is its own', ()=>{
    const SWP_NOSIZE = 0x1;
    const SWP_NOMOVE = 0x2;
    const SWP_NOACTIVATE = 0x10;
    const context = paintWorld();
    const { fns, memory } = context;
    const first = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 0, y: 0, width: 200, height: 200 });
    const second = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 100, y: 100, width: 200, height: 200 });
    drainPaints(context);
    fns.SetWindowPos.handler([first, 0, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE]);
    assert.equal(updateRect(context, first), null, 'its surface held it all along');
    assert.equal(updateRect(context, second), null, 'the one now beneath keeps its pixels');
});

test('a transparent sibling over a window that repaints paints again over it', ()=>{
    // WS_EX_TRANSPARENT clips nothing beneath it and shows because it is
    // painted after the siblings beneath it; repainting one of them paints
    // over it there, so it paints again there -- and nowhere else.
    const WS_EX_TRANSPARENT = 0x20;
    const context = paintWorld();
    const { fns, memory } = context;
    const page = createWindow(fns, memory, { style: WS_POPUP_STYLE | WS_VISIBLE,
        x: 0, y: 0, width: 300, height: 200 });
    memory.putString(TITLE, 'child');
    const label = fns.CreateWindowExA.handler([WS_EX_TRANSPARENT, CLASS_NAME, TITLE,
        WS_CHILD | WS_VISIBLE, 10, 10, 100, 20, page, 0, HINSTANCE, 0]);
    const picture = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: page,
        x: 0, y: 0, width: 200, height: 100 });
    const beside = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: page,
        x: 200, y: 100, width: 50, height: 50 });
    drainPaints(context);
    const RECT_IN = 0x11400;
    memory.putU32s(RECT_IN, [50, 0, 200, 100]);
    fns.InvalidateRect.handler([picture, RECT_IN, 1]);
    assert.deepEqual(updateRect(context, label), [40, 0, 100, 20], 'where the picture repaints');
    drainPaints(context);
    fns.InvalidateRect.handler([beside, 0, 1]);
    assert.equal(updateRect(context, label), null, 'not for a sibling it is not over');
});

test('a window that moves takes its pixels with it, and only what it left is painted', ()=>{
    // As SetWindowPos copies a window's bits. A launcher that moves itself on
    // every mouse move of a drag had itself and every control repainted, by
    // its own code, at every step. A top-level window's surface goes with it
    // and nothing is copied or painted, covered or not; a window inside one
    // has its pixels copied inside that window's surface, and its parent
    // paints the strip it left.
    const SWP_NOSIZE = 0x0001;
    const SWP_NOZORDER = 0x0004;
    const SWP_NOACTIVATE = 0x0010;
    const WM_ERASEBKGND = 0x0014;
    const WS_POPUP = 0x80000000;
    /** @type {any[]} */
    const scrolls = [];
    const { fns, memory, fills, dispatched } = setup({ paint: true, scrolls });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const drain = ()=>{
        while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
        {
            fns.ValidateRect.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0]);
        }
    };
    const desktop = ()=>fills.filter(fill=>fill.color === 0x808080 && !fill.quiet)
        .map(fill=>fill.rect);
    const hwnd = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
        x: 10, y: 20, width: 300, height: 200 });
    drain();
    fills.length = 0;
    dispatched.length = 0;
    const painting = ()=>dispatched.filter(message=>[WM_NCPAINT, WM_ERASEBKGND, WM_PAINT]
        .includes(message.message));

    fns.SetWindowPos.handler([hwnd, 0, 50, 20, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE]);
    assert.deepEqual(scrolls, [], 'nothing copied: its surface went with it');
    assert.equal(fns.GetUpdateRect.handler([hwnd, 0, 0]), 0, 'nothing of it is left to paint');
    assert.deepEqual(painting(), [], 'nothing was asked of its procedure');
    assert.deepEqual(desktop(), [], 'nor of the desktop');

    // Partly under another window, its pixels are still all its own.
    createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE, x: 300, y: 100,
        width: 100, height: 50 });
    drain();
    fns.SetWindowPos.handler([hwnd, 0, 60, 20, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE]);
    assert.deepEqual(scrolls, []);
    assert.equal(fns.GetUpdateRect.handler([hwnd, 0, 0]), 0);

    // A control moved inside it: copied in the window's surface, whose
    // corner is the context's origin.
    const control = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd,
        x: 5, y: 5, width: 50, height: 40 });
    drain();
    dispatched.length = 0;
    fns.SetWindowPos.handler([control, 0, 15, 5, 0, 0,
        SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE]);
    assert.deepEqual(scrolls, [{ rect: { left: 5, top: 5, right: 55, bottom: 45 }, dx: 10,
        dy: 0, clip: { left: 15, top: 5, right: 65, bottom: 45 } }], 'its pixels moved');
    assert.equal(fns.GetUpdateRect.handler([control, 0, 0]), 0, 'the control owes nothing');
    assert.equal(fns.GetUpdateRect.handler([hwnd, 0, 0]), 1, 'its parent paints the strip');
});
test('a window dragged -- moved while it holds the mouse -- paints nothing, its surface going'
    + ' along', ()=>{
    // A top-level window's surface moves with it: nothing is taken, drawn or
    // asked of its procedure at any step, and nothing is left to paint once
    // the mouse is let go.
    const SWP_NOSIZE = 0x0001;
    const SWP_NOZORDER = 0x0004;
    const SWP_NOACTIVATE = 0x0010;
    const WM_ERASEBKGND = 0x0014;
    const WS_POPUP = 0x80000000;
    /** @type {any[]} */
    const scrolls = [];
    const { fns, memory, fills, dispatched } = setup({ paint: true, scrolls });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const drain = ()=>{
        while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
        {
            fns.ValidateRect.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0]);
        }
    };
    const hwnd = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
        x: 10, y: 20, width: 300, height: 200 });
    drain();
    fills.length = 0;
    dispatched.length = 0;
    const move = (/** @type {number} */ x)=>fns.SetWindowPos.handler([hwnd, 0, x, 20, 0, 0,
        SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE]);

    fns.SetCapture.handler([hwnd]);
    move(50);
    move(90);
    assert.deepEqual(scrolls, [], 'nothing taken or drawn');
    assert.deepEqual(dispatched.filter(message=>[WM_NCPAINT, WM_ERASEBKGND, WM_PAINT]
        .includes(message.message)), [], 'nothing was asked of its procedure');
    fns.ReleaseCapture.handler();
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, WM_PAINT, WM_PAINT, PM_REMOVE]), 0,
        'let go, it has nothing to paint');

    // A control dragged inside it is held, its picture taken in the window's
    // surface and drawn there at every step.
    const control = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd,
        x: 5, y: 5, width: 50, height: 40 });
    drain();
    fns.SetCapture.handler([control]);
    fns.SetWindowPos.handler([control, 0, 15, 5, 0, 0,
        SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE]);
    assert.deepEqual(scrolls, [{ snapshot: { left: 5, top: 5, right: 55, bottom: 45 } },
        { paste: [15, 5] }], 'taken once, drawn where it now is');
    fns.ReleaseCapture.handler();
    assert.deepEqual(scrolls.at(-1), { drop: { left: 5, top: 5, right: 55, bottom: 45 } });
});
test('what a program draws in the middle of a paint pass is shown once, when the pass is over or '
    + 'its time', ()=>{
    // A frame painted before the page inside it would show the window with nothing inside. A
    // program that never paints still has its picture seen, the last one too.
    let clock = 0;
    /** @type {{ due: number, fire: () => void }[]} */
    const waiting = [];
    const { fns, memory, queue, service, presents } = setup({ paint: true, now: ()=>clock,
        later: (delay, fire)=>waiting.push({ due: clock + delay, fire }) > 0 });
    const advance = (/** @type {number} */ by)=>{
        clock += by;
        const due = waiting.filter(each=>each.due <= clock);
        due.forEach(each=>waiting.splice(waiting.indexOf(each), 1)[0].fire());
    };
    /** How often the screen is shown by what is done. @param {() => void} act */
    const shown = act=>{
        presents.length = 0;
        act();
        return presents.length;
    };
    const dc = { window: 1 };
    const draw = ()=>service.drawn(dc);
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    assert.equal(shown(draw), 1, 'a hidden window has nothing to paint');
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    assert.equal(shown(draw), 0, 'shown, it has everything to paint');
    assert.equal(shown(()=>pump(fns, hwnd)), 1, 'painted');
    assert.equal(shown(()=>advance(1000)), 0, 'and not again when the time is over');
    assert.equal(shown(draw), 1);

    // Drawn once, twice, and never painted.
    fns.InvalidateRect.handler([hwnd, 0, 0]);
    assert.equal(shown(()=>{
        draw();
        advance(100);
        draw();
        advance(149);
    }), 0);
    assert.equal(waiting.length, 1, 'one wait for the pass, not one a draw');
    assert.equal(shown(()=>advance(1)), 1, 'shown once, at the pass\'s 250 ms');
    assert.equal(presents.at(-1), dc, 'as the program drew it');
    assert.equal(shown(()=>advance(1000)), 0);
    assert.equal(shown(draw), 1, 'a window nobody paints holds nothing back for longer');

    // A pass that ends, and another begun before the first one's time.
    pump(fns, hwnd);
    fns.InvalidateRect.handler([hwnd, 0, 0]);
    draw();
    advance(200);
    pump(fns, hwnd);
    fns.InvalidateRect.handler([hwnd, 0, 0]);
    assert.equal(shown(draw), 0, 'a new pass is held again');
    assert.equal(shown(()=>advance(50)), 0, 'for a time of its own');
    assert.equal(shown(()=>advance(200)), 1);

    // The look that ends the pass has to reach here: the guest answers one at an empty queue.
    /** @type {(number | null)[]} */
    const stirs = [];
    queue.whenStirred(thread=>stirs.push(thread));
    pump(fns, hwnd);
    fns.InvalidateRect.handler([hwnd, 0, 0]);
    stirs.length = 0;
    draw();
    assert.deepEqual(stirs, [null], 'a draw held back stirs every queue');
    pump(fns, hwnd);
    stirs.length = 0;
    draw();
    assert.deepEqual(stirs, [], 'one shown at once does not');

    // Made valid with nothing painted: the pass is over all the same.
    fns.ValidateRect.handler([hwnd, 0]);
    pump(fns, hwnd);
    fns.InvalidateRect.handler([hwnd, 0, 0]);
    assert.equal(shown(draw), 0);
    fns.ValidateRect.handler([hwnd, 0]);
    assert.equal(shown(()=>pump(fns, hwnd)), 1);
});

test('a window with an area to paint is handed WM_PAINT when nothing else is queued', ()=>{
    // Made up at retrieval, as Windows does: never posted, so a hundred
    // invalidations are one paint, and the area stays until BeginPaint clears
    // it -- a look that does not remove finds the same paint again.
    const { fns, memory, queue, hwnd, dispatched } = withWindow();
    const announced = dispatched.length;
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    // Sent, not posted: the procedure hears WM_SHOWWINDOW first and, shown
    // for the first time, its own size last, both before this call returns,
    // because a program measures the window in the code that follows it.
    // Posting either one leaves the text rasterised for whatever default the
    // program started with.
    assert.deepEqual(dispatched.slice(announced).map(entry=>entry.message),
        [WM_SHOWWINDOW, WM_NCPAINT, 0x001c, WM_NCACTIVATE, 0x0006, 0x0007, WM_SIZE, WM_MOVE],
        'shown: the show message, the painting, the activation, then the size');
    assert.equal(dispatched[announced].wParam, 1, 'TRUE: the window is being shown');
    // Showing a window is the first thing that paints it.
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_PAINT, 'a shown window paints');
    fns.ValidateRect.handler([hwnd, 0]);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0,
        'nothing to paint');

    fns.InvalidateRect.handler([hwnd, 0, 0]);
    fns.InvalidateRect.handler([hwnd, 0, 0]);
    queue.post({ hwnd, message: WM_USER, wParam: 0, lParam: 0 });
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_USER, 'a posted message comes first');

    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_NOREMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_PAINT);
    assert.equal(memory.u32(MSG_BUFFER + MSG.hwnd), hwnd);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_PAINT,
        'once, however many invalidations');

    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0x100, 0x200, PM_REMOVE]), 0,
        'a range that excludes WM_PAINT does not get one');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1,
        'still there: retrieving does not paint');
    fns.DefWindowProcA.handler([hwnd, WM_PAINT, 0, 0]);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0,
        'the default procedure validates what nobody painted');
});

test('a transparent child paints after the siblings beneath it, an opaque one from the top', ()=>{
    // An installer's welcome page: its text is a WS_EX_TRANSPARENT static
    // made before the picture it sits on, so it is above the picture, and
    // the style is what gets it painted over the picture rather than first
    // and then covered. Without the style the stacking alone decides, and
    // the topmost child paints first.
    const WS_EX_TRANSPARENT = 0x20;
    const RDW_VALIDATE = 0x8;
    const RDW_NOCHILDREN = 0x40;
    /** @param {number} exStyle */
    const page = exStyle=>{
        const { fns, memory, hwnd } = withWindow();
        const child = (/** @type {number} */ extended)=>{
            memory.putString(TITLE, 'child');
            return fns.CreateWindowExA.handler([extended, CLASS_NAME, TITLE,
                WS_CHILD | WS_VISIBLE, 10, 10, 200, 100, hwnd, 0, HINSTANCE, 0]);
        };
        const label = child(exStyle);
        const picture = child(0);
        fns.ShowWindow.handler([hwnd, SW_SHOW]);
        /** @type {number[]} */
        const painted = [];
        while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) === 1)
        {
            if (memory.u32(MSG_BUFFER + MSG.message) === WM_PAINT)
            {
                const target = memory.u32(MSG_BUFFER + MSG.hwnd);
                painted.push(target);
                // The window alone: ValidateRect on a parent that does not
                // clip its children validates them too (RDW_VALIDATE, msg.c).
                fns.RedrawWindow.handler([target, 0, 0, RDW_VALIDATE | RDW_NOCHILDREN]);
            }
        }
        return { painted, hwnd, label, picture };
    };

    const over = page(WS_EX_TRANSPARENT);
    assert.deepEqual(over.painted, [over.hwnd, over.picture, over.label],
        'the parent, the picture beneath, then the transparent label on it');
    const opaque = page(0);
    assert.deepEqual(opaque.painted, [opaque.hwnd, opaque.label, opaque.picture],
        'the first child made is the topmost, and paints first');
});

test('the controls of a hidden window keep their paint until it shows, and get it in order', ()=>{
    // A game's console: a hidden window whose edit control it writes its log
    // into all along. The control owes a paint at every look into the queue,
    // and none is handed out until the window shows -- then the window
    // first, its controls after it.
    const RDW_VALIDATE = 0x8;
    const RDW_NOCHILDREN = 0x40;
    const { fns, memory, hwnd } = withWindow();
    const child = ()=>{
        memory.putString(TITLE, 'child');
        return fns.CreateWindowExA.handler([0, CLASS_NAME, TITLE,
            WS_CHILD | WS_VISIBLE, 10, 10, 200, 100, hwnd, 0, HINSTANCE, 0]);
    };
    const log = child();
    const button = child();
    fns.InvalidateRect.handler([log, 0, 0]);
    for (let look = 0; look < 3; look++)
    {
        assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0,
            'nothing to paint while the window is hidden');
    }
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, log, 0, 0, PM_REMOVE]), 0,
        'not even for the control by name');
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    /** @type {number[]} */
    const painted = [];
    while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) === 1)
    {
        if (memory.u32(MSG_BUFFER + MSG.message) === WM_PAINT)
        {
            const target = memory.u32(MSG_BUFFER + MSG.hwnd);
            painted.push(target);
            fns.RedrawWindow.handler([target, 0, 0, RDW_VALIDATE | RDW_NOCHILDREN]);
        }
    }
    assert.deepEqual(painted, [hwnd, log, button], 'the window, then its controls');
});

test('a paint dispatched to a window with no procedure is validated as the default one would', ()=>{
    // A control of a system class has no procedure here. Its WM_PAINT still
    // has to go somewhere that clears the area, or a program pumping with
    // PeekMessage retrieves the same paint for ever and never gets back to
    // its work -- which looks like a hang from outside.
    const { fns, memory, hwnd } = withWindow({ wndProc: 0 });
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    fns.InvalidateRect.handler([hwnd, 0, 0]);
    // The window has no procedure, so the sent show messages go nowhere. The
    // paint it still owes is made up at retrieval.
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_PAINT);
    assert.equal(fns.DispatchMessageA.handler([MSG_BUFFER]), 0);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0,
        'dispatched once, the area is clean');
});

test('ShowWindow answers only after the procedures it sent to have run', async()=>{
    // The failure this prevents: answering the host call while a procedure it
    // sent to is still pending hands control back to the guest, which reuses
    // its own stack under the procedure that is still standing on it.
    /** @type {(value: number) => void} */
    let answer = ()=>{};
    const pending = new Promise(resolve=>{
        answer = resolve;
    });
    const { fns, dispatched, hwnd } = withWindow({
        reply: message=>message.message === WM_SHOWWINDOW ? pending : 0,
    });

    const result = fns.ShowWindow.handler([hwnd, SW_SHOW]);
    assert.equal(typeof result.then, 'function', 'the show message is still running');
    assert.deepEqual(dispatched.map(entry=>entry.message), [WM_SHOWWINDOW],
        'and the activation and the size wait behind it');

    answer(0);
    assert.equal(await result, 0, 'SW_SHOW on a hidden window answers the state it found');
    assert.deepEqual(dispatched.map(entry=>entry.message),
        [WM_SHOWWINDOW, WM_NCPAINT, 0x001c, WM_NCACTIVATE, 0x0006, 0x0007, WM_SIZE, WM_MOVE],
        'the painting, the activation and the size went once the show message was answered');
});

test('past the show message\'s answer, the activation and the size run on the thread that '
    + 'called ShowWindow', async()=>{
    // Past an await the processor is another thread's, and callerThread names
    // that one: what ShowWindow sends after the first answer has to run on the
    // thread it named before it.
    const OTHER = { name: 'other' };
    const caller = { current: THREAD };
    const { fns, memory, dispatched } = setup({ caller,
        reply: message=>(message.message === WM_SHOWWINDOW
            ? Promise.resolve().then(()=>{
                caller.current = OTHER;
                return 0;
            })
            : 0) });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);

    await fns.ShowWindow.handler([hwnd, SW_SHOW]);
    const shown = dispatched.findIndex(entry=>entry.message === WM_SHOWWINDOW);
    const later = dispatched.slice(shown + 1).map(entry=>[entry.message, entry.thread?.name]);
    assert.deepEqual(later, [[WM_NCPAINT, 'main'], [0x001c, 'main'], [WM_NCACTIVATE, 'main'],
        [0x0006, 'main'], [0x0007, 'main'], [WM_SIZE, 'main'], [WM_MOVE, 'main']]);
});

test('WaitMessage yields until there is something to retrieve, and takes nothing', async()=>{
    const { fns, queue, tick, hwnd } = withWindow();
    const answer = /** @type {Promise<number>} */ (
        /** @type {any} */ (fns.WaitMessage.handler()));
    assert.equal(typeof answer.then, 'function', 'nothing to retrieve: it waits');
    let settled = false;
    answer.then(()=>{
        settled = true;
    });
    await tick();
    assert.equal(settled, false);

    queue.post({ hwnd, message: WM_USER, wParam: 0, lParam: 0 });
    await tick();
    await tick();
    assert.equal(await answer, 1);
    assert.equal(queue.depth(), 1, 'the message is still there for the pump');
    assert.equal(fns.WaitMessage.handler(), 1, 'and with one waiting it answers at once');
    assert.equal(argBytesOf(fns.WaitMessage), 0);
});

test('GetMessageA reports an error for a window filter that names nothing', ()=>{
    const { fns, parked } = setup();

    assert.equal(fns.GetMessageA.handler([MSG_BUFFER, 0x9999, 0, 0]), -1,
        'minus one, which is why a loop testing the result against zero is a bug');
    assert.deepEqual(parked, [], 'an error is not a reason to wait');
});

test('TranslateMessage turns a key down into a character message', ()=>{
    const { fns, memory, queue, hwnd } = withWindow();
    memory.putU32s(MSG_BUFFER, [hwnd, WM_KEYDOWN, 0x41, 0x001e0001, 0, 0, 0]);

    assert.notEqual(fns.TranslateMessage.handler([MSG_BUFFER]), 0);

    const character = queue.peek({ hwnd: null, first: 0, last: 0, remove: true });
    assert.equal(character?.message, WM_CHAR);
    assert.equal(character?.wParam, 0x61, 'an unmodified letter key produces the lowercase form');
    assert.equal(character?.lParam, 0x001e0001, 'the key data travels with it');
    assert.equal(character?.hwnd, hwnd);
});

test('TranslateMessage makes the character the held modifiers make, as ToUnicode would', ()=>{
    const { fns, memory, queue, keys, hwnd } = withWindow();
    /** @param {number} vk */
    const typed = vk=>{
        memory.putU32s(MSG_BUFFER, [hwnd, WM_KEYDOWN, vk, 0x00020001, 0, 0, 0]);
        fns.TranslateMessage.handler([MSG_BUFFER]);
        return queue.peek({ hwnd: null, first: 0, last: 0, remove: true })?.wParam;
    };

    keys.set(0x10, 0x8000);
    assert.equal(typed(0x41), 0x41, 'shift and a letter: the capital');
    assert.equal(typed(0x31), 0x21, 'shift and 1: the exclamation mark');
    keys.clear();
    keys.set(0x14, 0x0001);
    assert.equal(typed(0x41), 0x41, 'caps lock on');
    keys.clear();
    keys.set(0x11, 0x8000);
    assert.equal(typed(0x43), 0x03, 'control and C: its control code');
    keys.clear();
    assert.equal(typed(0x6b), 0x2b, 'the keypad\'s plus');
    assert.equal(typed(0xbf), 0x2f, 'and the slash key, which the old fallback had no row for');
});

test('TranslateMessage leaves alone what it cannot translate', ()=>{
    const { fns, memory, queue, hwnd } = withWindow();

    memory.putU32s(MSG_BUFFER, [hwnd, WM_USER, 0, 0, 0, 0, 0]);
    assert.equal(fns.TranslateMessage.handler([MSG_BUFFER]), 0);
    assert.equal(queue.depth(), 0);

    // A key that produces no character is still a key message, and the
    // documented return says so whether or not anything was posted.
    memory.putU32s(MSG_BUFFER, [hwnd, WM_KEYDOWN, 0x70, 0, 0, 0, 0]); // VK_F1
    assert.notEqual(fns.TranslateMessage.handler([MSG_BUFFER]), 0);
    assert.equal(queue.depth(), 0);
});

test('EnumChildWindows walks every descendant until the callback says stop', async()=>{
    const ENUMPROC = 0x405000;
    const { fns, memory, called } = setup({ hookReply: ()=>1 });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    const child = createWindow(fns, memory, { parent: hwnd, style: WS_CHILD });
    const grandchild = createWindow(fns, memory, { parent: child, style: WS_CHILD });
    const second = createWindow(fns, memory, { parent: hwnd, style: WS_CHILD });
    createWindow(fns, memory);

    assert.equal(argBytesOf(fns.EnumChildWindows), 12);
    assert.equal(await fns.EnumChildWindows.handler([hwnd, ENUMPROC, 0x77]), 1);
    assert.deepEqual(called.map(one=>one.args), [
        [child, 0x77], [grandchild, 0x77], [second, 0x77],
    ], 'children, their children, and never the other top-level window');
    assert.ok(called.every(one=>one.entry === ENUMPROC && one.thread === THREAD));

    const stopping = setup({ hookReply: ()=>0 });
    putClass(stopping.memory);
    stopping.fns.RegisterClassA.handler([CLASS_STRUCT]);
    const top = createWindow(stopping.fns, stopping.memory);
    createWindow(stopping.fns, stopping.memory, { parent: top, style: WS_CHILD });
    createWindow(stopping.fns, stopping.memory, { parent: top, style: WS_CHILD });
    await stopping.fns.EnumChildWindows.handler([top, ENUMPROC, 0]);
    assert.equal(stopping.called.length, 1, 'FALSE from the callback ends the walk');
});

test('DispatchMessageA reports what it would have called, and its answer', ()=>{
    const { fns, memory, dispatched, hwnd } = withWindow();
    memory.putU32s(MSG_BUFFER, [hwnd, WM_USER, 1, 2, 5, 0, 0]);

    assert.equal(fns.DispatchMessageA.handler([MSG_BUFFER]), 0x1234);
    assert.deepEqual(dispatched,
        [{ wndProc: WNDPROC, hwnd, message: WM_USER, wParam: 1, lParam: 2, time: 5 }]);
});

test('a message dispatched or looked for makes nothing for a wait or a conversion it has not',
    async()=>{
        const CALLS = 5000;
        const { fns, memory, hwnd } = withWindow();
        memory.putU32s(MSG_BUFFER, [hwnd, WM_USER, 1, 2, 5, 0, 0]);
        /** @param {string} file @param {() => void} call */
        const made = async(file, call)=>await bytesMadeIn(file, ()=>{
            for (let i = 0; i < CALLS; i++)
            {
                call();
            }
        }, { idle: [file], windows: 4 }) / CALLS;
        const dispatch = ()=>void fns.DispatchMessageA.handler([MSG_BUFFER]);
        const calls = await made('user32/windows.js', dispatch);
        assert.ok(calls < 150, `${calls} bytes a message in windows.js`);
        const text = await made('user32/unicode.js', dispatch);
        assert.ok(text < 8, `${text} bytes a message in unicode.js`);
        const look = await made('user32/windows.js', ()=>void fns.PeekMessageA.handler(
            [MSG_BUFFER, 0, WM_USER, WM_USER, PM_REMOVE]));
        assert.ok(look < 16, `${look} bytes a look that finds nothing`);
    });

test('DispatchMessageA has nothing to call for a thread message or a stale window', ()=>{
    const { fns, memory, dispatched } = withWindow();

    memory.putU32s(MSG_BUFFER, [0, WM_USER, 0, 0, 0, 0, 0]);
    assert.equal(fns.DispatchMessageA.handler([MSG_BUFFER]), 0);

    memory.putU32s(MSG_BUFFER, [0x9999, WM_USER, 0, 0, 0, 0, 0]);
    assert.equal(fns.DispatchMessageA.handler([MSG_BUFFER]), 0);

    assert.deepEqual(dispatched, [], 'neither one names a window procedure');
});

test('a WM_TIMER calls the TIMERPROC in its lParam only when a timer set it there', ()=>{
    const { fns, memory, dispatched, hwnd, queue } = withWindow();
    const TIMERPROC = 0x405500;
    queue.setTimer(hwnd, 3, 50, TIMERPROC);

    memory.putU32s(MSG_BUFFER, [hwnd, 0x0113, 3, TIMERPROC, 77, 0, 0]);
    fns.DispatchMessageA.handler([MSG_BUFFER]);
    assert.deepEqual(dispatched.map(call=>[call.wndProc, call.lParam]), [[TIMERPROC, 77]],
        'the timer\'s own procedure, with the tick count');

    // Posted by anyone, naming an address no timer registered.
    memory.putU32s(MSG_BUFFER, [hwnd, 0x0113, 3, 0x0bad0000, 0, 0, 0]);
    assert.equal(fns.DispatchMessageA.handler([MSG_BUFFER]), 0);
    memory.putU32s(MSG_BUFFER, [hwnd, 0x0113, 4, TIMERPROC, 0, 0, 0]);
    assert.equal(fns.DispatchMessageA.handler([MSG_BUFFER]), 0, 'nor one of another timer');
    assert.equal(dispatched.length, 1, 'neither is called');
});

test('a subclassed window is dispatched to its new procedure', ()=>{
    const { fns, memory, dispatched, hwnd } = withWindow();

    assert.equal(fns.SetWindowLongA.handler([hwnd, GWL_WNDPROC, 0x402000]), WNDPROC);
    memory.putU32s(MSG_BUFFER, [hwnd, WM_USER, 0, 0, 0, 0, 0]);
    fns.DispatchMessageA.handler([MSG_BUFFER]);

    assert.equal(dispatched[0].wndProc, 0x402000);
});

test('WM_DESTROY and WM_NCDESTROY are sent to the window going away, before it has gone',
    async()=>{
        // Sent, not posted: a program that destroys its window and then frees
        // what the procedure reads through GWL_USERDATA relies on the
        // procedure having run inside DestroyWindow. A queued WM_DESTROY
        // arrived after the free and the procedure called into freed memory.
        const { fns, dispatched, hwnd } = withWindow();
        assert.equal(await fns.DestroyWindow.handler([hwnd]), 1);
        assert.deepEqual(dispatched.map((/** @type {any} */ d)=>[d.hwnd, d.message]),
            [[hwnd, WM_DESTROY], [hwnd, WM_NCDESTROY]]);
        assert.equal(dispatched[0].wndProc, WNDPROC);
        assert.equal(fns.IsWindow.handler([hwnd]), 0, 'and only then is the handle gone');
        assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, 0]), 0, 'nothing queued');
    });

// --- the default window procedure ---

test('DefWindowProcA closes a window by destroying it', ()=>{
    const { fns, hwnd } = withWindow();

    assert.equal(fns.DefWindowProcA.handler([hwnd, WM_CLOSE, 0, 0]), 0);
    assert.equal(fns.IsWindow.handler([hwnd]), 0);
});

test('DefWindowProcA does not end the program when a window ends', ()=>{
    // Windows' default procedure does nothing with WM_DESTROY, and the
    // difference is not academic: a program of any size destroys windows all
    // the time -- a dialog, a tooltip, a splash screen -- and passes their
    // WM_DESTROY here because it has nothing to add. Quitting on each one ends
    // the process the first time any of them closes.
    const { fns, queue, hwnd } = withWindow();

    assert.equal(fns.DefWindowProcA.handler([hwnd, WM_DESTROY, 0, 0]), 0);
    assert.equal(queue.quitPending(), false);
});

test('DefWindowProcA(WM_SETCURSOR) asks the parent first, then sets the cursor of the '
    + 'window under it', ()=>{
    // As documented for WM_SETCURSOR: the parent decides first, and the
    // default sets the class cursor over the client area and the arrow
    // elsewhere. The cursor is the class's of the window wParam names, so a
    // parent that passes a child's message on sets the child's.
    const WM_SETCURSOR = 0x0020;
    const WM_MOUSEMOVE = 0x0200;
    const HTCLIENT = 1;
    const HTCAPTION = 2;
    const IDC_ARROW = 32512;
    const GCL_HCURSOR = -12;
    let parentAnswer = 0;
    const { fns, memory, dispatched, hwnd: parent } = withWindow({
        reply: message=>(message.message === WM_SETCURSOR ? parentAnswer : 0),
    });
    const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent });
    const overClient = (WM_MOUSEMOVE << 16 | HTCLIENT) >>> 0;
    dispatched.length = 0;

    assert.equal(fns.DefWindowProcA.handler([child, WM_SETCURSOR, child, overClient]), 1);
    assert.deepEqual(dispatched.map(({ hwnd, message, wParam, lParam })=>
        ({ hwnd, message, wParam, lParam })),
    [{ hwnd: parent, message: WM_SETCURSOR, wParam: child, lParam: overClient }],
    'the parent was asked with the same arguments');
    assert.equal(fns.GetCursor.handler(), 0x22, 'the class cursor is set');

    parentAnswer = 1;
    fns.SetCursor.handler([0x99]);
    assert.equal(fns.DefWindowProcA.handler([child, WM_SETCURSOR, child, overClient]), 1);
    assert.equal(fns.GetCursor.handler(), 0x99, 'a parent that answers TRUE has set it');

    fns.DefWindowProcA.handler([parent, WM_SETCURSOR, parent,
        (WM_MOUSEMOVE << 16 | HTCAPTION) >>> 0]);
    assert.equal(fns.GetCursor.handler(), IDC_ARROW, 'the frame shows the arrow');

    fns.SetClassLongA.handler([parent, GCL_HCURSOR, 0]);
    fns.SetCursor.handler([0x99]);
    assert.equal(fns.DefWindowProcA.handler([parent, WM_SETCURSOR, parent, overClient]), 0,
        'a class with no cursor leaves the client area to its procedure');
    assert.equal(fns.GetCursor.handler(), 0x99);
});

test('DefWindowProcA does nothing at all with a message it has no opinion on', ()=>{
    const { fns, queue, hwnd } = withWindow();

    assert.equal(fns.DefWindowProcA.handler([hwnd, WM_USER, 5, 6]), 0);
    assert.equal(fns.IsWindow.handler([hwnd]), 1);
    assert.equal(queue.depth(), 0);
    assert.equal(queue.quitPending(), false);
});

test('DefFrameProcA is the default procedure with an MDI client it ignores', ()=>{
    const { fns, hwnd } = withWindow();
    assert.equal(fns.DefFrameProcA.handler([hwnd, 0x1234, WM_USER, 5, 6]),
        fns.DefWindowProcA.handler([hwnd, WM_USER, 5, 6]));
    assert.equal(fns.DefFrameProcW.handler([hwnd, 0x1234, WM_USER, 5, 6]),
        fns.DefWindowProcW.handler([hwnd, WM_USER, 5, 6]));
    assert.deepEqual([argBytesOf(fns.DefFrameProcA), argBytesOf(fns.DefFrameProcW)], [20, 20]);
});

test('DefMDIChildProc is the child\'s default procedure, which is DefWindowProc', ()=>{
    const { fns, hwnd } = withWindow();
    assert.equal(fns.DefMDIChildProcA.handler([hwnd, WM_USER, 5, 6]),
        fns.DefWindowProcA.handler([hwnd, WM_USER, 5, 6]));
    assert.equal(fns.DefMDIChildProcW.handler([hwnd, WM_USER, 5, 6]),
        fns.DefWindowProcW.handler([hwnd, WM_USER, 5, 6]));
    assert.deepEqual([argBytesOf(fns.DefMDIChildProcA), argBytesOf(fns.DefMDIChildProcW)], [16,
        16]);
});

// --- the stack every one of them pops ---

test('every function declares the stack its arguments occupy', ()=>{
    const { fns } = setup();
    /** @type {Record<string, number>} */
    const expected = {
        RegisterClassA: 4,
        RegisterClassExA: 4,
        UnregisterClassA: 8,
        GetClassInfoA: 12,
        CreateWindowExA: 48,
        CreateWindowA: 44,
        DestroyWindow: 4,
        ShowWindow: 8,
        IsWindow: 4,
        GetClientRect: 8,
        GetWindowRect: 8,
        MoveWindow: 24,
        SetWindowTextA: 8,
        GetWindowTextA: 12,
        GetWindowLongA: 8,
        SetWindowLongA: 12,
        PostMessageA: 16,
        PostQuitMessage: 4,
        PeekMessageA: 20,
        GetMessageA: 16,
        TranslateMessage: 4,
        DispatchMessageA: 4,
        DefWindowProcA: 16,
    };

    const table = /** @type {Record<string, { argBytes?: number, sig?: string }>} */ (
        /** @type {unknown} */ (fns));

    for (const [name, argBytes] of Object.entries(expected))
    {
        // stdcall: the callee pops these bytes itself, so a wrong count corrupts
        // the guest stack silently rather than failing here.
        assert.equal(argBytesOf(table[name]), argBytes, `${name} pops the wrong number of bytes`);
    }

    // Checked over the whole table rather than against a list of names: this
    // file's table is three tables merged, and a list would have to be edited
    // every time a function lands, which is a list that stops being read.
    for (const [name, entry] of Object.entries(table))
    {
        assert.equal(Number.isInteger(argBytesOf(entry)) && argBytesOf(entry) % 4 === 0, true,
            `${name} declares argBytes ${argBytesOf(entry)}, which is not a stack slot count`);
    }
});

test('CreateWindowA is CreateWindowExA without the extended style', ()=>{
    const { fns, memory } = withWindow();
    memory.putString(TITLE, 'Plain');

    const hwnd = fns.CreateWindowA.handler(
        [CLASS_NAME, TITLE, WS_VISIBLE, 1, 2, 30, 40, 0, 0, HINSTANCE, 0]);

    assert.ok(hwnd > 0);
    fns.GetWindowRect.handler([hwnd, RECT_BUFFER]);
    assert.equal(memory.u32(RECT_BUFFER + RECT.left), 1);
    assert.equal(memory.u32(RECT_BUFFER + RECT.right), 31);
    assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) & WS_VISIBLE, WS_VISIBLE);
});

// --- telling a new window that it exists ---

/** CREATESTRUCTA, by the offsets a guest compiled against. */
const CREATESTRUCT = Object.freeze({
    lpCreateParams: 0x00,
    hInstance: 0x04,
    hMenu: 0x08,
    hwndParent: 0x0c,
    cy: 0x10,
    cx: 0x14,
    y: 0x18,
    x: 0x1c,
    style: 0x20,
    lpszName: 0x24,
    lpszClass: 0x28,
    dwExStyle: 0x2c,
});

const WM_CREATE = 0x0001;
const WM_NCCREATE = 0x0081;
/** Sent first to an overlapped or sizable window being made (WmCreateOverlappedSeq). */
const WM_GETMINMAXINFO = 0x0024;
const WM_NCCALCSIZE = 0x0083;

test('a new window is announced to its procedure with a CREATESTRUCT', ()=>{
    // A procedure does its setup in WM_CREATE. A program that never receives it
    // gets a window that looks real from every angle and does nothing, which
    // from outside is a program waiting for something it should have started.
    const { memory, fns, dispatched } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    memory.putString(TITLE, 'Main');
    // A top-level window's hMenu is a menu, which has to exist.
    const menu = fns.CreateMenu.handler();

    const hwnd = fns.CreateWindowExA.handler(
        [0x200, CLASS_NAME, TITLE, 0x10000000, 10, 20, 300, 200, 0, menu, HINSTANCE, 0x999]);

    // A window created visible hears its size and its place inside the same
    // call, as the real CreateWindowEx sends them once WM_CREATE is answered:
    // a program that never calls ShowWindow measures the screen it lays itself
    // out and rasterises its text for from what it is told here.
    // And, the application's first window shown, that the application is
    // the active one: brought to the top (WM_WINDOWPOSCHANGING), then
    // WM_ACTIVATEAPP, WM_NCACTIVATE, WM_ACTIVATE, WM_SETFOCUS.
    assert.deepEqual(dispatched.map(entry=>entry.message),
        [WM_GETMINMAXINFO, WM_NCCREATE, WM_NCCALCSIZE, WM_CREATE, WM_SIZE, WM_MOVE, WM_SHOWWINDOW,
            0x0046, 0x001c, WM_NCACTIVATE, 0x0006, 0x0007, WM_NCPAINT]);
    assert.equal(dispatched[1].lParam, dispatched[3].lParam,
        'WM_NCCREATE carries the same structure');
    const message = dispatched[3];
    assert.equal(message.message, WM_CREATE);
    assert.equal(message.wndProc, WNDPROC);
    assert.equal(message.hwnd, hwnd);
    assert.equal(message.wParam, 0);

    const at = message.lParam;
    assert.notEqual(at, 0, 'the structure lives in guest memory the procedure can read');
    assert.equal(memory.u32(at + CREATESTRUCT.lpCreateParams), 0x999,
        'the last argument is how a program hands its own object to its procedure');
    assert.equal(memory.u32(at + CREATESTRUCT.hInstance), HINSTANCE);
    assert.equal(memory.u32(at + CREATESTRUCT.hMenu), menu);
    assert.equal(memory.u32(at + CREATESTRUCT.hwndParent), 0);
    assert.equal(memory.u32(at + CREATESTRUCT.cx), 300);
    assert.equal(memory.u32(at + CREATESTRUCT.cy), 200);
    assert.equal(memory.u32(at + CREATESTRUCT.x), 10);
    assert.equal(memory.u32(at + CREATESTRUCT.y), 20);
    assert.equal(memory.u32(at + CREATESTRUCT.style), 0x10000000);
    assert.equal(memory.u32(at + CREATESTRUCT.lpszName), TITLE);
    assert.equal(memory.u32(at + CREATESTRUCT.lpszClass), CLASS_NAME);
    assert.equal(memory.u32(at + CREATESTRUCT.dwExStyle), 0x200);

    const size = dispatched[4];
    assert.equal(size.message, WM_SIZE);
    assert.equal(size.hwnd, hwnd);
    assert.equal(size.wParam, 0, 'SIZE_RESTORED');
    fns.GetClientRect.handler([hwnd, RECT_BUFFER]);
    const clientWidth = memory.u32(RECT_BUFFER + RECT.right)
        - memory.u32(RECT_BUFFER + RECT.left);
    const clientHeight = memory.u32(RECT_BUFFER + RECT.bottom)
        - memory.u32(RECT_BUFFER + RECT.top);
    assert.equal(size.lParam >>> 16, clientHeight, 'the client height, not the frame');
    assert.equal(size.lParam & 0xffff, clientWidth, 'and the client width');
    const place = dispatched[5];
    assert.equal(place.hwnd, hwnd);
    assert.equal(place.lParam >>> 16, 20, 'the y it was created at');
    assert.equal(place.lParam & 0xffff, 10, 'and the x');
    assert.deepEqual([dispatched[6].wParam, dispatched[6].lParam], [1, 0], 'shown');
});

test('CreateWindowEx asks an overlapped or sizable window its limits first, and keeps to them',
    ()=>{
        // msg.c WmCreateOverlappedSeq: WM_GETMINMAXINFO before WM_NCCREATE, for
        // a window with WS_THICKFRAME or neither WS_POPUP nor WS_CHILD; the size
        // is held between the smallest and largest tracking sizes.
        const WS_POPUP = 0x80000000;
        const SM_CXMINTRACK = 34;
        const SM_CYMINTRACK = 35;
        const { memory, fns, dispatched } = setup({ heap: true });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        /** @param {number} hwnd */
        const sizeOf = hwnd=>{
            fns.GetWindowRect.handler([hwnd, RECT_BUFFER]);
            return [memory.u32(RECT_BUFFER + 8) - memory.u32(RECT_BUFFER),
                memory.u32(RECT_BUFFER + 12) - memory.u32(RECT_BUFFER + 4)];
        };
        memory.putString(TITLE, 'Tiny');
        const overlapped = fns.CreateWindowExA.handler([0, CLASS_NAME, TITLE, 0, 0, 0, 1, 1, 0, 0,
            HINSTANCE, 0]);
        assert.equal(dispatched[0].message, WM_GETMINMAXINFO);
        assert.deepEqual(sizeOf(overlapped), [fns.GetSystemMetrics.handler([SM_CXMINTRACK]),
            fns.GetSystemMetrics.handler([SM_CYMINTRACK])], 'no smaller than the tracking size');

        dispatched.length = 0;
        const popup = fns.CreateWindowExA.handler([0, CLASS_NAME, TITLE, WS_POPUP, 0, 0, 1, 1, 0, 0,
            HINSTANCE, 0]);
        assert.equal(dispatched[0].message, WM_NCCREATE,
            'a popup without a sizing frame is not asked');
        assert.deepEqual(sizeOf(popup), [1, 1]);
    });

test('a window created hidden hears only that it is being created', ()=>{
    // A hidden window is told nothing about a size or a place it does not
    // have on screen yet, nor that it is shown.
    const { memory, fns, dispatched } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    createWindow(fns, memory);

    assert.deepEqual(dispatched.map(m=>m.message),
        [WM_GETMINMAXINFO, WM_NCCREATE, WM_NCCALCSIZE, WM_CREATE],
        'hidden: its limits asked, then the two creates only');
});

test('CreateWindowEx tells the hook, then the procedure, in the order user32\'s message '
    + 'tests pin', ()=>{
    // WmCreateInvisiblePopupSeq and WmCreatePopupSeq, less what this layer
    // does not send (WM_GETMINMAXINFO, the WM_WINDOWPOS pair, the painting):
    // HCBT_CREATEWND, WM_NCCREATE, WM_NCCALCSIZE, WM_CREATE, WM_SIZE
    // (SIZE_RESTORED) and WM_MOVE, shown or not; and for a window created
    // visible WM_SHOWWINDOW(1) and the activation -- HCBT_ACTIVATE, the
    // WM_WINDOWPOSCHANGING that brings it to the top, WM_ACTIVATEAPP to each
    // of the application's top-level windows, the hidden one too. This
    // procedure answers WM_ACTIVATE itself, so no DefWindowProc calls
    // SetFocus and no HCBT_SETFOCUS is heard: the activation puts the focus
    // in the window without one (win32u set_active_window).
    /** @type {string[]} */
    const log = [];
    const { memory, fns } = setup({
        heap: true,
        reply: message=>{
            log.push(`0x${message.message.toString(16)}:${message.wParam}`);
            return message.message === WM_NCCREATE ? 1 : 0;
        },
        hookReply: (entry, args)=>{
            log.push(`hook:${args[0]}`);
            return 0;
        },
    });
    fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 0]);
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);

    createWindow(fns, memory, { style: 0x80000000 });
    assert.deepEqual(log, [`hook:${HCBT_CREATEWND}`, '0x81:0', '0x83:0', '0x1:0', '0x5:0', '0x3:0'],
        'hidden');

    log.length = 0;
    createWindow(fns, memory, { style: 0x80000000 | WS_VISIBLE });
    assert.deepEqual(log, [`hook:${HCBT_CREATEWND}`, '0x81:0', '0x83:0', '0x1:0', '0x5:0', '0x3:0',
        '0x18:1', `hook:${HCBT_ACTIVATE}`, '0x46:0', '0x1c:1', '0x1c:1', '0x86:1', '0x6:1',
        '0x7:0', '0x85:1'], 'visible');
});

test('WM_NCCREATE answered FALSE refuses the window, which hears WM_NCDESTROY alone', ()=>{
    // As documented for WM_NCCREATE: FALSE and CreateWindowEx answers NULL.
    const { memory, fns, dispatched } = setup({
        heap: true, reply: message=>(message.message === WM_NCCREATE ? 0 : 1),
    });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);

    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    assert.equal(hwnd, 0);
    assert.deepEqual(dispatched.map(m=>m.message), [WM_GETMINMAXINFO, WM_NCCREATE, WM_NCDESTROY]);
    assert.equal(fns.IsWindow.handler([dispatched[0].hwnd]), 0, 'and nothing is left behind');
});

test('the CREATESTRUCT is freed once the procedure has seen it', ()=>{
    const { memory, fns, dispatched, released } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    createWindow(fns, memory);

    assert.ok(released.includes(dispatched[1].lParam), 'the CREATESTRUCT is freed');
    assert.ok(released.includes(dispatched[2].lParam), 'and the RECT WM_NCCALCSIZE was handed');
    assert.ok(released.includes(dispatched[0].lParam), 'and the MINMAXINFO it was asked with');
    assert.equal(released.length, 3, 'and nothing else was allocated');
});

test('a procedure answering -1 refuses the window', ()=>{
    // How a program refuses a window it cannot set up. The handle must not
    // survive: a caller checks for zero and carries on with whatever it has.
    const { memory, fns } = setup({ heap: true, reply: ()=>-1 });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);

    const hwnd = createWindow(fns, memory);

    assert.equal(hwnd, 0);
    assert.equal(fns.IsWindow.handler([hwnd]), 0, 'and nothing is left behind');
});

test('a procedure that answers late leaves the caller a promise to park on', async()=>{
    /** @type {(value: number) => void} */
    let answer = ()=>{};
    const pending = new Promise(resolve=>{
        answer = resolve;
    });
    const { memory, fns } = setup({ heap: true, reply: ()=>pending });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);

    const result = createWindow(fns, memory);
    assert.equal(typeof result.then, 'function', 'sending is running guest code, which waits');

    // TRUE to WM_NCCREATE, and anything but -1 to WM_CREATE.
    answer(1);
    assert.notEqual(await result, 0, 'and the handle arrives when the procedure is done');
});

test('a build with no heap makes the window anyway', ()=>{
    // Degraded, not broken: without guest memory there is nowhere to put a
    // CREATESTRUCT, and a window nobody was told about beats no window at all.
    const { memory, fns, dispatched } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);

    assert.notEqual(createWindow(fns, memory), 0);
    assert.equal(dispatched.length, 0);
});

test('a class with no procedure is not announced to anything', ()=>{
    const { memory, fns, dispatched } = setup({ heap: true });
    putClass(memory, { wndProc: 0 });
    fns.RegisterClassA.handler([CLASS_STRUCT]);

    assert.notEqual(createWindow(fns, memory), 0);
    assert.equal(dispatched.length, 0);
});

test('DefWindowProcA answers WM_NCCREATE with TRUE', ()=>{
    // FALSE means "do not make this window", and a default that said so would
    // refuse every window whose procedure passes the message on.
    const { fns } = setup();
    assert.equal(fns.DefWindowProcA.handler([0x40, WM_NCCREATE, 0, 0]), 1);
});

// --- finding a window that already exists ---

test('a window is found by its class, its title, or both', ()=>{
    const { memory, fns } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);

    const CLASS_QUERY = 0x11400;
    const TITLE_QUERY = 0x11500;
    memory.putString(CLASS_QUERY, 'MainWnd');
    memory.putString(TITLE_QUERY, 'Main');

    assert.equal(fns.FindWindowA.handler([CLASS_QUERY, 0]), hwnd);
    assert.equal(fns.FindWindowA.handler([0, TITLE_QUERY]), hwnd);
    assert.equal(fns.FindWindowA.handler([CLASS_QUERY, TITLE_QUERY]), hwnd);
    assert.equal(fns.FindWindowA.handler([0, 0]), hwnd, 'both absent means the first there is');
});

test('a name that matches nothing answers with nothing', ()=>{
    // The answer that matters most. A program discovers a copy of itself this
    // way, and an installer refuses to run while what it installs is open --
    // both read "not found" as permission to continue, so a window that is not
    // the one asked for is a worse answer than no window at all.
    const { memory, fns } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    createWindow(fns, memory);

    const OTHER = 0x11400;
    memory.putString(OTHER, 'SomeOtherClass');
    assert.equal(fns.FindWindowA.handler([OTHER, 0]), 0,
        'a class nobody registered names nothing');

    const WRONG_TITLE = 0x11500;
    memory.putString(WRONG_TITLE, 'Not This One');
    assert.equal(fns.FindWindowA.handler([0, WRONG_TITLE]), 0);
});

test('the search ignores case, as Windows does', ()=>{
    const { memory, fns } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);

    const SHOUTED = 0x11400;
    memory.putString(SHOUTED, 'MAIN');
    assert.equal(fns.FindWindowA.handler([0, SHOUTED]), hwnd);
});

test('a destroyed window is not found', ()=>{
    const { memory, fns } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    const TITLE_QUERY = 0x11500;
    memory.putString(TITLE_QUERY, 'Main');

    assert.equal(fns.DestroyWindow.handler([hwnd]), 1);
    assert.equal(fns.FindWindowA.handler([0, TITLE_QUERY]), 0);
});

test('FindWindowEx searches one parent\'s children and resumes after one', ()=>{
    const { memory, fns } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const parent = createWindow(fns, memory);
    const first = createWindow(fns, memory, { parent, style: WS_CHILD });
    const second = createWindow(fns, memory, { parent, style: WS_CHILD });

    assert.equal(fns.FindWindowExA.handler([parent, 0, 0, 0]), first);
    assert.equal(fns.FindWindowExA.handler([parent, first, 0, 0]), second,
        'resuming walks the rest, which is how a caller enumerates them');
    assert.equal(fns.FindWindowExA.handler([parent, second, 0, 0]), 0, 'and then runs out');
    assert.equal(fns.FindWindowExA.handler([0, 0, 0, 0]), parent,
        'a top-level search does not descend into children');
});

test('both spellings pop the stack their signature declares', ()=>{
    const { fns } = setup();
    assert.equal(argBytesOf(fns.FindWindowA), 8);
    assert.equal(argBytesOf(fns.FindWindowExA), 16);
});

test('a window procedure that has not returned is named while it is inside', async()=>{
    // The call log writes a call when it answers, so a procedure that never
    // returns is the one call missing from it -- and it is the one holding the
    // thread that pumps the queue, and with it the whole program.
    /** @type {any[]} */
    const open = [];
    /** @type {(value: number) => void} */
    let answer = ()=>{};
    const pending = new Promise(resolve=>{
        answer = resolve;
    });

    watchDispatch({ dispatching: open }, { hwnd: 0x40b8, message: 0x1c }, pending);
    assert.deepEqual(open.map(held=>[held.hwnd, held.message]), [[0x40b8, 0x1c]]);

    answer(0);
    await pending;
    await Promise.resolve();
    assert.deepEqual(open, [], 'and it is gone the moment the procedure answers');
});

test('a procedure that answered at once leaves nothing behind', ()=>{
    // Most messages never suspend at all: the handler answers a number and the
    // call is over before it is recorded.
    /** @type {any[]} */
    const open = [];
    assert.equal(watchDispatch({ dispatching: open }, { hwnd: 1, message: 2 }, 0), 0);
    assert.deepEqual(open, []);
    Object.freeze(open);
    assert.equal(watchDispatch({ dispatching: open }, { hwnd: 1, message: 2 }, 0), 0,
        'and was never written down');
});

test('calls over in any order each take their own record away, and a record serves again',
    async()=>{
        /** @type {any[]} */
        const open = [];
        /** @type {((answer: number) => void)[]} */
        const answers = [];
        const enter = (/** @type {number} */ message)=>void watchDispatch({ dispatching: open },
            { hwnd: 5, message }, new Promise(resolve=>{
                answers[message] = resolve;
            }));
        const messages = ()=>open.map(held=>held.message);
        const over = async(/** @type {number} */ message)=>{
            answers[message](0);
            await new Promise(resolve=>setImmediate(resolve));
        };
        [1, 2, 3].forEach(enter);
        const second = open[1];
        await over(2);
        assert.deepEqual(messages(), [1, 3]);
        enter(4);
        assert.equal(open[2], second, 'no other made while one is free');
        assert.deepEqual(messages(), [1, 3, 4]);
        await over(1);
        await over(4);
        assert.deepEqual(messages(), [3]);
        await over(3);
        assert.deepEqual(messages(), []);
    });

test('a procedure that threw is not left standing for ever', async()=>{
    /** @type {any[]} */
    const open = [];
    const failed = Promise.reject(new Error('the procedure faulted'));
    watchDispatch({ dispatching: open }, { hwnd: 3, message: 4 }, failed);
    await failed.catch(()=>{});
    await Promise.resolve();
    assert.deepEqual(open, []);
});

test('TranslateMessage delivers the character the host composed, once', ()=>{
    // The host knows the layout, the dead keys and the input method; this file
    // knows only a table of virtual keys. So the host composes and this
    // delivers -- and delivers exactly one, which is the whole contract: a
    // character posted by whoever composed it as well would arrive twice.
    const h = setup();
    h.memory.putU32s(MSG_BUFFER, [0x40, WM_KEYDOWN, 0x41, 0x001e0001, 0, 0, 0]);
    h.queue.compose(0xe9, 0x001e0001);

    assert.equal(h.fns.TranslateMessage.handler([MSG_BUFFER]), 1);
    const posted = h.queue.peek({ hwnd: null, first: 0, last: 0, remove: true });
    assert.equal(posted?.message, WM_CHAR);
    assert.equal(posted?.wParam, 0xe9, 'the composed character, not the virtual key');
    assert.equal(h.queue.peek({ hwnd: null, first: 0, last: 0, remove: true }), null,
        'and only the one');
});

test('a key the host composed nothing for still translates from the table', ()=>{
    // A recorded session and a test send key presses and no text at all.
    const h = setup();
    h.memory.putU32s(MSG_BUFFER, [0x40, WM_KEYDOWN, 0x41, 0x001e0001, 0, 0, 0]);

    assert.equal(h.fns.TranslateMessage.handler([MSG_BUFFER]), 1);
    assert.equal(h.queue.peek({ hwnd: null, first: 0, last: 0, remove: true })?.wParam, 0x61);
});

test('a VK_PACKET press translates into the character typed with it', ()=>{
    // SendInput's KEYEVENTF_UNICODE and a phone's keyboard: no key types the
    // character, and the layout table has nothing for VK_PACKET.
    const h = setup();
    h.queue.compose(0x436, 0x00360001);
    h.memory.putU32s(MSG_BUFFER, [0x40, WM_KEYDOWN, 0xe7, 0x00360001, 0, 0, 0]);

    assert.equal(h.fns.TranslateMessage.handler([MSG_BUFFER]), 1);
    assert.equal(h.queue.peek({ hwnd: null, first: 0, last: 0, remove: true })?.wParam, 0x436);
});

test('a VK_PACKET press keeps its character through a MSG of the program\'s own', ()=>{
    // PuTTY translates a MSG it fills itself, the scan code masked off its lParam.
    const h = setup();
    const typed = [0x436, 0x36];
    for (const character of typed)
    {
        const lParam = (1 | (character & 0xff) << 16) >>> 0;
        h.queue.compose(character, lParam);
        h.queue.post({ hwnd: 0x40, message: WM_KEYDOWN, wParam: 0xe7, lParam, x: 0, y: 0 });
    }
    for (const character of typed)
    {
        const press = h.queue.peek({ hwnd: null, first: WM_KEYDOWN, last: WM_KEYDOWN,
            remove: true });
        assert.equal(press?.wParam, 0xe7);
        h.memory.putU32s(MSG_BUFFER, [0x40, WM_KEYDOWN, 0xe7, 1, 0, 0, 0]);
        assert.equal(h.fns.TranslateMessage.handler([MSG_BUFFER]), 1);
        assert.equal(h.queue.peek({ hwnd: null, first: 0x102, last: 0x102, remove: true })?.wParam,
            character);
    }
});

test('a modifier does not take the character meant for the key after it', ()=>{
    // A modifier goes down producing nothing. Handing it the next character in
    // the queue would put it on the wrong press and lose the right one.
    const h = setup();
    h.queue.compose(0x41, 0x001e0001);

    h.memory.putU32s(MSG_BUFFER, [0x40, WM_KEYDOWN, 0x10, 0x002a0001, 0, 0, 0]);
    h.fns.TranslateMessage.handler([MSG_BUFFER]);
    assert.equal(h.queue.peek({ hwnd: null, first: 0, last: 0, remove: true }), null,
        'the shift produced nothing');

    h.memory.putU32s(MSG_BUFFER, [0x40, WM_KEYDOWN, 0x41, 0x001e0001, 0, 0, 0]);
    h.fns.TranslateMessage.handler([MSG_BUFFER]);
    assert.equal(h.queue.peek({ hwnd: null, first: 0, last: 0, remove: true })?.wParam, 0x41);
});

// --- hooks ---

test('a CBT hook is told of a window before its procedure is, and can refuse it', ()=>{
    // A framework attaches its own object to the window from this hook and
    // subclasses the procedure there, so what WM_CREATE reaches is the
    // framework. That is why the hook comes first.
    const { memory, fns, dispatched, called } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hook = fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 1]);
    assert.notEqual(hook, 0);

    const hwnd = createWindow(fns, memory);
    assert.equal(called.length, 1);
    const [{ entry, args, thread }] = called;
    assert.equal(entry, HOOK_PROC);
    assert.equal(args[0], HCBT_CREATEWND);
    assert.equal(args[1], hwnd);
    assert.equal(thread, THREAD, 'named, because the send after it is made after an await');
    // lParam is a CBT_CREATEWND whose first word is the CREATESTRUCT the
    // procedure is then handed.
    assert.equal(memory.u32(args[2]), dispatched[1].lParam);
    assert.equal(memory.u32(dispatched[1].lParam + CREATESTRUCT.lpszClass), CLASS_NAME);
    assert.deepEqual(dispatched.map(m=>m.message),
        [WM_GETMINMAXINFO, WM_NCCREATE, WM_NCCALCSIZE, WM_CREATE]);
    assert.equal(dispatched[3].lParam, dispatched[1].lParam);
    assert.equal(dispatched[3].thread, THREAD);
});

test('SetWindowsHookEx refuses what Windows refuses whatever the type, each with its reason', ()=>{
    // user32:msg's test_set_hook. Every type is accepted for what it is,
    // journal hooks too (decided in SetWindowsHookExA's own comment).
    const { fns, errors } = setup({ threadExists: ()=>true });
    const set = (/** @type {number[]} */ ...args)=>fns.SetWindowsHookExA.handler(args);
    const WH_JOURNALRECORD = 0;
    const WH_SYSMSGFILTER = 6;
    const WH_KEYBOARD_LL = 13;
    const WH_MOUSE_LL = 14;
    assert.equal(set(WH_CBT, HOOK_PROC, 0, 0), 0, 'a hook for every thread names its module');
    assert.equal(set(WH_CBT, 0, HINSTANCE, 1), 0);
    assert.equal(set(15, HOOK_PROC, HINSTANCE, 0), 0);
    assert.equal(set(-2, HOOK_PROC, HINSTANCE, 0), 0);
    for (const type of [WH_JOURNALRECORD, WH_SYSMSGFILTER, WH_KEYBOARD_LL, WH_MOUSE_LL])
    {
        assert.equal(set(type, HOOK_PROC, HINSTANCE, 1), 0, `type ${type} hears every thread`);
    }
    assert.equal(fns.UnhookWindowsHookEx.handler([0xdeadbeef]), 0);
    assert.deepEqual(errors, [1428, 1427, 1426, 1426, 1429, 1429, 1429, 1429, 1404]);

    errors.length = 0;
    for (const hook of [set(WH_CBT, HOOK_PROC, HINSTANCE, 1), set(WH_CBT, HOOK_PROC, 0, 1),
        set(WH_MOUSE_LL, HOOK_PROC, 0, 0), set(WH_KEYBOARD_LL, HOOK_PROC, HINSTANCE, 0),
        set(-1, HOOK_PROC, HINSTANCE, 0)])
    {
        assert.notEqual(hook, 0);
        assert.equal(fns.UnhookWindowsHookEx.handler([hook]), 1);
    }
    assert.deepEqual(errors, [], 'a thread\'s own hook needs no module, nor a low-level one');
});

test('SetWindowsHookA hooks the calling thread; UnhookWindowsHook takes it off by its procedure',
    ()=>{
        // The form from before SetWindowsHookEx: comctl32's toolbar test
        // subclasses the toolbar from a CBT hook installed so.
        const caller = { current: /** @type {any} */ ({ id: 7 }) };
        const { memory, fns, called } = setup({ heap: true, caller, threadExists: ()=>true });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        assert.equal(argBytesOf(fns.SetWindowsHookA), 8);
        assert.equal(argBytesOf(fns.UnhookWindowsHook), 8);
        const hook = fns.SetWindowsHookA.handler([WH_CBT, HOOK_PROC]);
        assert.notEqual(hook, 0);

        const hwnd = createWindow(fns, memory);
        assert.deepEqual(called.map(c=>[c.entry, c.args[0], c.args[1]]),
            [[HOOK_PROC, HCBT_CREATEWND, hwnd]]);
        assert.equal(fns.UnhookWindowsHook.handler([WH_CBT, HOOK_PROC + 1]), 0,
            'another procedure is not this hook');
        assert.equal(fns.UnhookWindowsHook.handler([WH_CBT, HOOK_PROC]), 1);
        assert.equal(fns.UnhookWindowsHook.handler([WH_CBT, HOOK_PROC]), 0, 'gone already');
        assert.equal(fns.UnhookWindowsHookEx.handler([hook]), 0);
        createWindow(fns, memory);
        assert.equal(called.length, 1, 'nobody hooks the second window');
    });

test('a hook SetWindowsHookA installs is not heard by another thread', ()=>{
    const caller = { current: /** @type {any} */ ({ id: 7 }) };
    const { memory, fns, called } = setup({ heap: true, caller, threadExists: ()=>true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    fns.SetWindowsHookW.handler([WH_CBT, HOOK_PROC]);
    caller.current = { id: 8 };
    createWindow(fns, memory);
    assert.equal(called.length, 0);
});

test('an out-of-context WinEvent hook is called at its thread\'s next look at its messages', ()=>{
    const caller = { current: /** @type {any} */ ({ id: 7 }) };
    const { fns, called } = setup({ caller, threadExists: ()=>true });
    const WINEVENT_OUTOFCONTEXT = 0;
    const EVENT_OBJECT_SHOW = 0x8002;
    const hook = fns.SetWinEventHook.handler([1, 0x7fffffff, 0, HOOK_PROC, 0, 0,
        WINEVENT_OUTOFCONTEXT]);
    assert.notEqual(hook, 0);
    assert.equal(fns.NotifyWinEvent.handler([EVENT_OBJECT_SHOW, 0, -8, 0]), 0);
    assert.equal(called.length, 0, 'not yet: it waits for the queue to be looked at');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_NOREMOVE]), 0,
        'and is no message');
    assert.deepEqual(called.map(c=>[c.entry, c.args.slice(0, 6), c.thread]),
        [[HOOK_PROC, [hook, EVENT_OBJECT_SHOW, 0, -8 >>> 0, 0, 7], caller.current]]);
});

test('a WH_MOUSE_LL hook of the calling thread is shown each piece of injected mouse input '
    + 'before it is queued, and can take it away', ()=>{
    // user32:msg's MOUSE_LL test: mouse_event's move, button and move are
    // heard as WM_MOUSEMOVE, WM_LBUTTONUP, WM_MOUSEMOVE, flagged injected.
    const WH_MOUSE_LL = 14;
    const caller = { current: /** @type {any} */ ({ id: 7 }) };
    /** @type {number[][]} */
    const shown = [];
    let refuse = 0;
    const context = setup({ heap: true, caller, threadExists: ()=>true,
        hookReply: (_entry, args)=>{
            const at = args[2];
            shown.push([args[0], args[1],
                ...[0, 4, 8, 12, 20].map(offset=>context.memory.u32(at + offset))]);
            return refuse;
        } });
    const { fns, inputs } = context;
    assert.notEqual(fns.SetWindowsHookExA.handler([WH_MOUSE_LL, HOOK_PROC, HINSTANCE, 0]), 0);
    const MOUSEEVENTF_MOVE = 0x0001;
    const MOUSEEVENTF_LEFTUP = 0x0004;
    fns.mouse_event.handler([MOUSEEVENTF_MOVE, -1, 0, 0, 0x55]);
    fns.mouse_event.handler([MOUSEEVENTF_LEFTUP, 0, 0, 0, 0]);
    // [code, message, x, y, mouseData, flags, extra]
    assert.deepEqual(shown, [[0, 0x0200, 9, 20, 0, 1, 0x55], [0, 0x0202, 10, 20, 0, 1, 0]]);
    assert.equal(inputs.length, 2);
    refuse = 1;
    fns.mouse_event.handler([MOUSEEVENTF_LEFTUP, 0, 0, 0, 0]);
    assert.equal(inputs.length, 2, 'taken away');
});

test('device input is shown to a low-level hook on the hook\'s own thread, and a thread that '
    + 'never looks at its queue holds it for LowLevelHooksTimeout at most', async()=>{
    // The input layer asks through the queue's seam. No hook: nothing is
    // asked. A hook is called as its thread next looks at its queue, with
    // the device's MSLLHOOKSTRUCT -- where the cursor is, not injected -- and
    // what it answers decides; unanswered, the timeout lets the input in.
    const WH_MOUSE_LL = 14;
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (worker) };
    /** @type {(() => void)[]} */
    const timers = [];
    /** @type {number[][]} */
    const shown = [];
    let refuse = 1;
    const context = setup({ heap: true, caller, threadExists: id=>id === 2,
        later: (/** @type {number} */ _ms, /** @type {() => void} */ fn)=>{
            timers.push(fn);
            return true;
        },
        hookReply: (_entry, args)=>{
            shown.push([args[1], ...[0, 4, 8, 12, 16].map(at=>context.memory.u32(args[2] + at))]);
            return refuse;
        } });
    const { fns, queue } = context;
    const seam = /** @type {any} */ (queue).lowLevel;
    assert.equal(seam.hooked('mouse'), false, 'no hook installed');
    const hook = fns.SetWindowsHookExA.handler([WH_MOUSE_LL, HOOK_PROC, HINSTANCE, 0]);
    assert.equal(seam.hooked('mouse'), true);
    assert.equal(seam.hooked('keyboard'), false);

    caller.current = null;
    const move = { hwnd: 0, message: 0x0203, wParam: 0, lParam: 0, x: 5, y: 6, time: 9 };
    const answer = seam.show('mouse', move);
    assert.equal(typeof answer?.then, 'function', 'waits for the hook\'s thread');
    assert.deepEqual(shown, [], 'not called on nobody\'s thread');
    caller.current = worker;
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    assert.equal(await answer, 1);
    // [message, x, y, mouseData, flags, time]: a double-click is a click to it.
    assert.deepEqual(shown, [[0x0201, 5, 6, 0, 0, 9]]);

    caller.current = null;
    const unanswered = seam.show('mouse', move);
    timers.forEach(fire=>fire());
    assert.equal(await unanswered, 0, 'in after the timeout');

    caller.current = worker;
    fns.UnhookWindowsHookEx.handler([hook]);
    assert.equal(seam.hooked('mouse'), false);
    refuse = 0;
});

test('a device key is shown to a low-level keyboard hook with its side and flags', async()=>{
    const WH_KEYBOARD_LL = 13;
    /** @type {number[][]} */
    const shown = [];
    const context = setup({ heap: true, hookReply: (_entry, args)=>{
        shown.push([args[1], ...[0, 4, 8, 12].map(at=>context.memory.u32(args[2] + at))]);
        return 0;
    } });
    const { fns, queue } = context;
    fns.SetWindowsHookExA.handler([WH_KEYBOARD_LL, HOOK_PROC, 0, 0]);
    const seam = /** @type {any} */ (queue).lowLevel;
    // A right control let go: extended, released.
    await seam.show('keyboard', { hwnd: 0, message: 0x0101, wParam: 0x11,
        lParam: (0xc0000001 | 1 << 24 | 0x1d << 16) >>> 0, time: 4 });
    // A right shift pressed with Alt down, as a system key.
    await seam.show('keyboard', { hwnd: 0, message: 0x0104, wParam: 0x10,
        lParam: (0x20000001 | 0x36 << 16) >>> 0, time: 5 });
    // [message, vkCode, scanCode, flags, time]
    assert.deepEqual(shown, [[0x0101, 0xa3, 0x1d, 0x81, 4], [0x0104, 0xa1, 0x36, 0x20, 5]]);
});

test('a WH_KEYBOARD_LL hook is shown an injected key with its KBDLLHOOKSTRUCT', async()=>{
    const WH_KEYBOARD_LL = 13;
    const caller = { current: /** @type {any} */ ({ id: 7 }) };
    /** @type {number[][]} */
    const shown = [];
    const context = setup({ heap: true, caller, threadExists: ()=>true,
        hookReply: (_entry, args)=>{
            shown.push([args[1], ...[0, 4, 8, 16].map(at=>context.memory.u32(args[2] + at))]);
            return 0;
        } });
    const { fns, memory, inputs } = context;
    fns.SetWindowsHookExA.handler([WH_KEYBOARD_LL, HOOK_PROC, 0, 0]);
    const INPUT = 0x10000;
    const INPUT_KEYBOARD = 1;
    const KEYEVENTF_KEYUP = 0x0002;
    memory.writeMemory(INPUT, new Uint8Array(new Uint32Array([
        INPUT_KEYBOARD, 0x41 | 0x1e << 16, 0, 0, 0x99, 0, 0,
        INPUT_KEYBOARD, 0x41 | 0x1e << 16, KEYEVENTF_KEYUP, 0, 0, 0, 0]).buffer));
    assert.equal(await fns.SendInput.handler([2, INPUT, 28]), 2);
    // [message, vkCode, scanCode, flags, extra]: LLKHF_INJECTED, and LLKHF_UP on the release.
    assert.deepEqual(shown, [[0x0100, 0x41, 0x1e, 0x10, 0x99], [0x0101, 0x41, 0x1e, 0x90, 0]]);
    assert.equal(inputs.length, 2);
});

test('a low-level keyboard hook hears the key a press names and the message the keys make',
    ()=>{
        // user32:input's keyboard sequences: sides for shift, control and alt
        // named without one, a scan code's key (the keypad's arrows with
        // NumLock off), VK_PACKET for a character alone, and with Alt down a
        // system key flagged LLKHF_ALTDOWN unless Control is down too.
        const WH_KEYBOARD_LL = 13;
        /** @type {number[][]} */
        const shown = [];
        const context = setup({ heap: true, hookReply: (_entry, args)=>{
            shown.push([args[1], context.memory.u32(args[2]), context.memory.u32(args[2] + 4),
                context.memory.u32(args[2] + 8)]);
            return 0;
        } });
        const { fns, keys } = context;
        fns.SetWindowsHookExA.handler([WH_KEYBOARD_LL, HOOK_PROC, 0, 0]);
        /** @param {number} vk @param {number} scan @param {number} flags */
        const press = (vk, scan, flags)=>{
            shown.length = 0;
            fns.keybd_event.handler([vk, scan, flags, 0]);
            return shown[0];
        };
        const [UP, EXTENDED, SCANCODE] = [0x0002, 0x0001, 0x0008];
        assert.deepEqual(press(0x10, 1, 0), [0x0100, 0xa0, 1, 0x10], 'VK_SHIFT is the left one');
        assert.deepEqual(press(0x11, 1, EXTENDED), [0x0100, 0xa3, 1, 0x11],
            'an extended VK_CONTROL the right one');
        assert.deepEqual(press(0xa1, 1, 0), [0x0100, 0xa1, 1, 0x11], 'the right shift is extended');
        assert.deepEqual(press(0, 0x36, SCANCODE), [0x0100, 0xa1, 0x36, 0x10]);
        assert.deepEqual(press(0, 0x4b, SCANCODE), [0x0100, 0x25, 0x4b, 0x10], 'NumLock off: left');
        keys.set(0x90, 0x01);
        assert.deepEqual(press(0, 0x4b, SCANCODE), [0x0100, 0x64, 0x4b, 0x10], 'NumLock on: 4');
        keys.delete(0x90);

        assert.deepEqual(press(0xa4, 1, 0), [0x0104, 0xa4, 1, 0x30], 'Alt itself: a system key');
        keys.set(0x12, 0x8000);
        assert.deepEqual(press(0x46, 2, 0), [0x0104, 0x46, 2, 0x30]);
        assert.deepEqual(press(0xa4, 3, UP), [0x0101, 0xa4, 3, 0x90], 'Alt let go: a plain key up');
        keys.set(0x11, 0x8000);
        assert.deepEqual(press(0x46, 4, 0), [0x0100, 0x46, 4, 0x10], 'Alt with Control: plain');
    });

test('a character put in alone is VK_PACKET, its whole code the scan code', async()=>{
    const WH_KEYBOARD_LL = 13;
    /** @type {number[][]} */
    const shown = [];
    const context = setup({ heap: true, hookReply: (_entry, args)=>{
        shown.push([context.memory.u32(args[2]), context.memory.u32(args[2] + 4)]);
        return 0;
    } });
    const { fns, memory } = context;
    fns.SetWindowsHookExA.handler([WH_KEYBOARD_LL, HOOK_PROC, 0, 0]);
    const INPUT = 0x10000;
    const KEYEVENTF_UNICODE = 0x0004;
    memory.writeMemory(INPUT, new Uint8Array(new Uint32Array([
        1, 0x3c0 << 16, KEYEVENTF_UNICODE, 0, 0, 0, 0,
        1, 0x11 | 0x3c0 << 16, KEYEVENTF_UNICODE, 0, 0, 0, 0]).buffer));
    assert.equal(await fns.SendInput.handler([2, INPUT, 28]), 2);
    assert.deepEqual(shown, [[0xe7, 0x3c0], [0xa2, 0xc0]],
        'with a key named, the key (sided) and the low byte');
});

test('a move of nothing is not shown to a low-level mouse hook', ()=>{
    const WH_MOUSE_LL = 14;
    const { fns, called, inputs } = setup({ heap: true });
    fns.SetWindowsHookExA.handler([WH_MOUSE_LL, HOOK_PROC, HINSTANCE, 0]);
    fns.mouse_event.handler([0x0001, 0, 0, 0, 0]);
    assert.equal(called.length, 0);
    assert.equal(inputs.length, 1, 'and still goes in');
    fns.mouse_event.handler([0x0001, 1, -1, 0, 0]);
    assert.equal(called.length, 1);
});

test('input waits for a low-level hook of another thread until that thread looks at its queue, '
    + 'or LowLevelHooksTimeout passes', async()=>{
    // user32:msg's MOUSE_LL test from another thread: the main thread's hook
    // hears the worker's mouse_event while the main thread pumps, because
    // the worker is held in mouse_event until it has.
    const WH_MOUSE_LL = 14;
    const caller = { current: /** @type {any} */ ({ id: 7 }) };
    /** @type {{ delay: number, fire: () => void }[]} */
    const timers = [];
    const { fns, called, inputs } = setup({ heap: true, caller, threadExists: ()=>true,
        later: (delay, fire)=>{
            timers.push({ delay, fire });
            return true;
        } });
    fns.SetWindowsHookExA.handler([WH_MOUSE_LL, HOOK_PROC, HINSTANCE, 0]);
    caller.current = { id: 8 };
    const held = fns.mouse_event.handler([0x0001, 1, 0, 0, 0]);
    assert.equal(called.length, 0, 'not on the thread putting it in');
    assert.equal(inputs.length, 0, 'which waits for it');
    assert.equal(timers[0].delay, 300);
    caller.current = { id: 7 };
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_NOREMOVE]);
    assert.deepEqual(called.map(c=>[c.entry, c.args[0], c.args[1],
        /** @type {any} */ (c.thread).id]), [[HOOK_PROC, 0, 0x0200, 7]]);
    assert.equal(await held, 0);
    assert.equal(inputs.length, 1);

    caller.current = { id: 8 };
    const late = fns.mouse_event.handler([0x0001, 1, 0, 0, 0]);
    timers[1].fire();
    assert.equal(await late, 0);
    assert.equal(inputs.length, 2, 'in after the timeout, the hook still to hear it');
    assert.equal(called.length, 1);
});

test('the window manager raises its WinEvents among the messages where Windows does', ()=>{
    // user32:msg's sequences: EVENT_OBJECT_CREATE after WM_CREATE, _SHOW after
    // WM_WINDOWPOSCHANGING, _LOCATIONCHANGE after WM_WINDOWPOSCHANGED,
    // _FOCUS between WM_KILLFOCUS and WM_SETFOCUS, _NAMECHANGE with
    // WM_SETTEXT, _HIDE before WM_WINDOWPOSCHANGED, _DESTROY before WM_DESTROY.
    const WM_SETFOCUS = 0x0007;
    const WM_KILLFOCUS = 0x0008;
    const WM_SETTEXT_ = 0x000c;
    const WM_CREATE_ = 0x0001;
    /**
     * Messages and events in the order they came: a message by its number,
     * an event as 'e' and its number.
     *
     * @type {(number | string)[]}
     */
    const order = [];
    const context = setup({ heap: true,
        reply: message=>{
            order.push(message.message);
            return context.fns.DefWindowProcA.handler([message.hwnd, message.message,
                message.wParam, message.lParam]);
        },
        hookReply: (_entry, args)=>{
            order.push(`e${args[1].toString(16)}`);
            return 0;
        } });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    assert.notEqual(fns.SetWinEventHook.handler([1, 0x7fffffff, HINSTANCE, HOOK_PROC, 0, 0, 4]),
        0);
    const hwnd = createWindow(fns, memory);
    const created = order.indexOf(WM_CREATE_);
    assert.equal(order[created + 1], 'e8000', 'CREATE right after WM_CREATE');

    order.length = 0;
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    const shown = order.indexOf('e8002');
    assert.ok(shown > order.indexOf(WM_WINDOWPOSCHANGING)
        && shown < order.indexOf(WM_WINDOWPOSCHANGED), order.join(' '));
    assert.ok(order.indexOf('e3') > shown, 'EVENT_SYSTEM_FOREGROUND as it is activated');

    const other = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd });
    fns.SetFocus.handler([hwnd]);
    order.length = 0;
    fns.SetFocus.handler([other]);
    assert.deepEqual(order.filter(item=>item === WM_KILLFOCUS || item === WM_SETFOCUS
        || item === 'e8005'), [WM_KILLFOCUS, 'e8005', WM_SETFOCUS]);

    order.length = 0;
    fns.MoveWindow.handler([hwnd, 30, 40, 300, 200, 0]);
    assert.ok(order.lastIndexOf('e800b') > order.lastIndexOf(WM_WINDOWPOSCHANGED), order.join(' '));

    order.length = 0;
    memory.putString(TITLE, 'Renamed');
    fns.SetWindowTextA.handler([hwnd, TITLE]);
    assert.deepEqual(order, [WM_SETTEXT_, 'e800c']);

    order.length = 0;
    fns.ShowWindow.handler([hwnd, SW_HIDE]);
    const hidden = order.indexOf('e8003');
    assert.ok(hidden > order.indexOf(WM_WINDOWPOSCHANGING)
        && hidden < order.indexOf(WM_WINDOWPOSCHANGED), order.join(' '));

    order.length = 0;
    fns.DestroyWindow.handler([hwnd]);
    assert.ok(order.indexOf('e8001') >= 0 && order.indexOf('e8001') < order.indexOf(WM_DESTROY),
        order.join(' '));
});

test('a child tells its parents WM_PARENTNOTIFY when it is made and before it is destroyed, '
    + 'is hidden first, and hands its focus to its parent', ()=>{
    // msg.c WmCreateChildSeq and WmDestroyChildSeq.
    const WM_PARENTNOTIFY = 0x0210;
    const WM_SETFOCUS = 0x0007;
    const WM_KILLFOCUS = 0x0008;
    /** @type {[number, number, number, number][]} */
    const log = [];
    const context = setup({ heap: true, reply: message=>{
        log.push([message.hwnd, message.message, message.wParam, message.lParam]);
        return context.fns.DefWindowProcA.handler([message.hwnd, message.message,
            message.wParam, message.lParam]);
    } });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const parent = createWindow(fns, memory, { style: WS_VISIBLE });
    log.length = 0;
    const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent, menu: 7 });
    const notes = log.filter(([, message])=>message === WM_PARENTNOTIFY);
    assert.deepEqual(notes, [[parent, WM_PARENTNOTIFY, 7 << 16 | WM_CREATE, child]]);
    const created = log.findIndex(([, message])=>message === WM_PARENTNOTIFY);
    assert.ok(created > log.findIndex(([, message])=>message === WM_MOVE), 'after WM_MOVE');

    fns.SetFocus.handler([child]);
    log.length = 0;
    fns.DestroyWindow.handler([child]);
    const order = log.map(([hwnd, message])=>`${hwnd === parent ? 'p' : 'c'}${message}`);
    const at = (/** @type {string} */ what)=>order.indexOf(what);
    assert.ok(at(`p${WM_PARENTNOTIFY}`) === 0, order.join(' '));
    assert.equal(log[0][2], 7 << 16 | WM_DESTROY);
    assert.ok(at(`c${WM_SHOWWINDOW}`) < at(`c${WM_WINDOWPOSCHANGING}`), order.join(' '));
    assert.ok(at(`c${WM_WINDOWPOSCHANGED}`) < at(`c${WM_KILLFOCUS}`), order.join(' '));
    assert.ok(at(`c${WM_KILLFOCUS}`) < at(`p${WM_SETFOCUS}`), order.join(' '));
    assert.ok(at(`p${WM_SETFOCUS}`) < at(`c${WM_DESTROY}`), order.join(' '));
    assert.equal(fns.GetFocus.handler(), parent);
});

test('a child made with WS_EX_NOPARENTNOTIFY tells its parent nothing', ()=>{
    const WM_PARENTNOTIFY = 0x0210;
    const WS_EX_NOPARENTNOTIFY = 0x00000004;
    /** @type {number[]} */
    const seen = [];
    const context = setup({ heap: true, reply: message=>{
        seen.push(message.message);
        return 0;
    } });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const parent = createWindow(fns, memory);
    memory.putString(TITLE, 'child');
    const child = fns.CreateWindowExA.handler([WS_EX_NOPARENTNOTIFY, CLASS_NAME, TITLE, WS_CHILD,
        0, 0, 10, 10, parent, 1, HINSTANCE, 0]);
    fns.DestroyWindow.handler([child]);
    assert.equal(seen.includes(WM_PARENTNOTIFY), false);
});

test('DefWindowProc answers WM_RBUTTONUP with WM_CONTEXTMENU at the point on the screen, and a '
    + 'child passes WM_CONTEXTMENU to its parent', ()=>{
    const WM_RBUTTONUP = 0x0205;
    const WM_CONTEXTMENU = 0x007b;
    /** @type {[number, number, number, number][]} */
    const log = [];
    const context = setup({ heap: true, reply: message=>{
        log.push([message.hwnd, message.message, message.wParam, message.lParam]);
        return context.fns.DefWindowProcA.handler([message.hwnd, message.message,
            message.wParam, message.lParam]);
    } });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const parent = createWindow(fns, memory, { style: WS_VISIBLE });
    const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent, x: 5, y: 6 });
    fns.ClientToScreen.handler([child, MSG_BUFFER]);
    const origin = { x: memory.u32(MSG_BUFFER) | 0, y: memory.u32(MSG_BUFFER + 4) | 0 };
    log.length = 0;
    fns.SendMessageA.handler([child, WM_RBUTTONUP, 0, 3 << 16 | 2]);
    const point = ((origin.y + 3) << 16 | (origin.x + 2)) >>> 0;
    assert.deepEqual(log.filter(([, message])=>message === WM_CONTEXTMENU),
        [[child, WM_CONTEXTMENU, child, point], [parent, WM_CONTEXTMENU, child, point]]);
});

test('a window SetWindowPos only resizes hears no WM_NCPAINT before WM_WINDOWPOSCHANGED', ()=>{
    // comctl32's updown test, add_updown_with_edit_seq: its frame waits for
    // its next paint.
    /** What the child heard. @type {number[]} */
    const seen = [];
    let child = 0;
    const context = setup({ heap: true, reply: message=>{
        if (message.hwnd === child)
        {
            seen.push(message.message);
        }
        return context.fns.DefWindowProcA.handler([message.hwnd, message.message,
            message.wParam, message.lParam]);
    } });
    const { fns, memory } = context;
    putClass(memory);
    // No CS_HREDRAW or CS_VREDRAW, which repaint the whole window as it is sized.
    memory.putU32s(CLASS_STRUCT, [0]);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const parent = createWindow(fns, memory, { style: WS_VISIBLE });
    child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE | 0x00800000,
        parent, width: 80, height: 30 });
    seen.length = 0;
    fns.MoveWindow.handler([child, 10, 20, 60, 30, 1]);
    const changed = seen.indexOf(WM_WINDOWPOSCHANGED);
    assert.ok(changed > 0);
    assert.equal(seen.slice(0, changed).includes(WM_NCPAINT), false, seen.join(' '));
});

test('GWLP_HWNDPARENT moves a child, gives a window on the desktop its owner, and never closes a '
    + 'loop', ()=>{
    // win.c test_parent_owner. Setting a desktop child's owner to itself once
    // made it its own parent, and the window manager walked up for ever.
    const GWLP_HWNDPARENT = -8;
    const GA_PARENT = 1;
    const GW_OWNER = 4;
    const { fns, memory } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const main = createWindow(fns, memory);
    const main2 = createWindow(fns, memory);
    const child = createWindow(fns, memory, { style: WS_CHILD, parent: main });
    const moved = createWindow(fns, memory, { style: WS_CHILD, parent: main });
    const desktop = fns.GetDesktopWindow.handler();
    /** @param {number} value */
    const set = value=>fns.SetWindowLongA.handler([moved, GWLP_HWNDPARENT, value]);
    const parentOf = ()=>fns.GetAncestor.handler([moved, GA_PARENT]);
    assert.equal(set(main2), main);
    assert.equal(parentOf(), main2);
    assert.equal(set(child), main2);
    assert.equal(parentOf(), child);
    assert.equal(set(desktop), child);
    assert.equal(parentOf(), desktop);
    assert.equal(fns.GetWindowLongA.handler([moved, GWLP_HWNDPARENT]), 0);
    // A child of the desktop now: its owner from here on, never itself.
    assert.equal(set(moved), 0);
    assert.equal(fns.GetWindow.handler([moved, GW_OWNER]), 0);
    assert.equal(parentOf(), desktop);
    assert.equal(set(child), 0);
    assert.equal(fns.GetWindow.handler([moved, GW_OWNER]), child);
    assert.equal(set(0), child);
    assert.equal(fns.GetWindow.handler([moved, GW_OWNER]), 0);
    assert.equal(fns.SetWindowLongA.handler([desktop, GWLP_HWNDPARENT, main2]), 0,
        'not on the desktop');
    // A child cannot be put under its own child.
    const inner = createWindow(fns, memory, { style: WS_CHILD, parent: child });
    assert.equal(fns.SetWindowLongA.handler([child, GWLP_HWNDPARENT, inner]), 0);
    assert.equal(fns.GetAncestor.handler([child, GA_PARENT]), main);
});

test('TileWindows places the windows one after the other, each once the one before has '
    + 'returned', async()=>{
    // win.c test_tile_windows: tiling a parent's children all at once had
    // their procedures running side by side, and the program crashed.
    let running = 0;
    let most = 0;
    const context = setup({ heap: true, reply: message=>{
        if (message.message !== WM_WINDOWPOSCHANGING)
        {
            return context.fns.DefWindowProcA.handler([message.hwnd, message.message,
                message.wParam, message.lParam]);
        }
        running++;
        most = Math.max(most, running);
        return Promise.resolve().then(()=>{
            running--;
            return 0;
        });
    } });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const WS_CAPTION = 0x00c00000;
    const WS_THICKFRAME = 0x00040000;
    const parent = await createWindow(fns, memory, { style: WS_VISIBLE });
    for (let at = 0; at < 3; at++)
    {
        await createWindow(fns, memory, {
            style: WS_CHILD | WS_VISIBLE | WS_CAPTION | WS_THICKFRAME, parent });
    }
    most = 0;
    assert.equal(await fns.TileWindows.handler([parent, 0, 0, 0, 0]), 3);
    assert.equal(most, 1);
    most = 0;
    assert.equal(await fns.CascadeWindows.handler([parent, 0, 0, 0, 0]), 3);
    assert.equal(most, 1);
});

test('a keyboard hook is shown every key message taken, and can discard it', ()=>{
    // A game that keeps its key state in a WH_KEYBOARD hook heard no key at
    // all while only CBT hooks were called: Enter on its title did nothing.
    let refuse = false;
    const { fns, queue, called } = setup({ hookReply: ()=>(refuse ? 1 : 0) });
    fns.SetWindowsHookExA.handler([WH_KEYBOARD, HOOK_PROC, 0, 1]);
    queue.post({ hwnd: 0, message: WM_KEYDOWN, wParam: 0x0d, lParam: 0x001c0001 });
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_NOREMOVE]), 1);
    assert.deepEqual(called.at(-1)?.args, [3, 0x0d, 0x001c0001], 'HC_NOREMOVE on a look');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.deepEqual(called.at(-1)?.args, [0, 0x0d, 0x001c0001], 'HC_ACTION on the take');
    queue.post({ hwnd: 0, message: WM_KEYDOWN, wParam: 0x41, lParam: 0x001e0001 });
    refuse = true;
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0,
        'a hook that answers nonzero takes the message away');
});

test('a GetMessage hook is shown every message retrieved, through the MSG it may change',
    ()=>{
        // A game that keeps its key state in a WH_GETMESSAGE hook saw its
        // menus answer keys through its window procedure and its player never
        // move while the hook was installed and never called.
        /** @type {number[][]} */
        const shown = [];
        /** @type {any} */
        let read = null;
        const { fns, queue, memory } = setup({ hookReply: (entry, args)=>{
            shown.push([...args, read(args[2] + MSG.message), read(args[2] + MSG.wParam)]);
            // A hook may rewrite the message before the caller sees it.
            memory.putU32s(args[2] + MSG.wParam, [0x42]);
            return 0;
        } });
        read = (/** @type {number} */ at)=>memory.u32(at);
        fns.SetWindowsHookExA.handler([WH_GETMESSAGE, HOOK_PROC, 0, 1]);
        queue.post({ hwnd: 0, message: WM_KEYDOWN, wParam: 0x41, lParam: 0x001e0001 });
        assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_NOREMOVE]), 1);
        assert.deepEqual(shown.at(-1), [0, PM_NOREMOVE, MSG_BUFFER, WM_KEYDOWN, 0x41],
            'HC_ACTION and PM_NOREMOVE on a look, the MSG already written');
        assert.equal(fns.GetMessageA.handler([MSG_BUFFER, 0, 0, 0]), 1);
        assert.deepEqual(shown.at(-1)?.slice(0, 3), [0, PM_REMOVE, MSG_BUFFER],
            'PM_REMOVE on the take');
        assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 0x42,
            'the caller sees what the hook left');
    });

test('the hook arguments go back when a mouse or activation hook fails', async()=>{
    const error = new Error('failed hook');
    let later = false;
    const { memory, fns, queue, released, called } = setup({ heap: true, hookReply: ()=>{
        if (later)
        {
            return Promise.reject(error);
        }
        throw error;
    } });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    released.length = 0;
    fns.SetWindowsHookExA.handler([WH_MOUSE, HOOK_PROC, 0, 1]);
    queue.post({ hwnd, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0 });
    const look = ()=>fns.PeekMessageA.handler([MSG_BUFFER, 0, WM_LBUTTONDOWN, WM_LBUTTONDOWN,
        PM_NOREMOVE]);
    assert.throws(look, error);
    later = true;
    await assert.rejects(look(), error);
    later = false;
    const WH_MOUSE_LL = 14;
    fns.SetWindowsHookExA.handler([WH_MOUSE_LL, HOOK_PROC, HINSTANCE, 0]);
    assert.throws(()=>fns.mouse_event.handler([1, 1, 1, 0, 0]), error);
    fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 0]);
    assert.throws(()=>fns.SetActiveWindow.handler([hwnd]), error);
    assert.equal(called.length, 4);
    assert.equal(called[3].args[0], HCBT_ACTIVATE);
    assert.deepEqual(released, called.map(one=>one.args[2]));
});

test('a mouse hook is shown every mouse message taken, with where it is, and can discard it',
    ()=>{
        // A game that reads its buttons in a WH_MOUSE hook saw its pointer
        // move, through GetCursorPos, and no click land while the hook was
        // installed and never called.
        let refuse = false;
        /** @type {number[][]} */
        const shown = [];
        /** @type {any} */
        let functions = null;
        const { fns, queue, memory } = setup({ heap: true, hookReply: (entry, args)=>{
            const fields = [0, 4, 8, 12, 16].map(at=>memory.u32(args[2] + at));
            shown.push([...args.slice(0, 2), ...fields]);
            return refuse ? 1 : 0;
        }, reply: (/** @type {any} */ message)=>functions.DefWindowProcA.handler(
            [message.hwnd, message.message, message.wParam, message.lParam]) });
        functions = fns;
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
        const POINT = TEXT_BUFFER;
        memory.putU32s(POINT, [10, 20]);
        fns.ClientToScreen.handler([hwnd, POINT]);
        const [x, y] = [memory.u32(POINT), memory.u32(POINT + 4)];
        fns.SetWindowsHookExA.handler([WH_MOUSE, HOOK_PROC, 0, 1]);
        queue.post({ hwnd: 0, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0, x, y });
        assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_NOREMOVE]), 1);
        assert.deepEqual(shown.at(-1), [3, WM_LBUTTONDOWN, x, y, hwnd, 1, 0],
            'HC_NOREMOVE on a look: the message, and the point on the screen, the window and '
            + 'HTCLIENT');
        assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
        assert.deepEqual(shown.at(-1)?.slice(0, 2), [0, WM_LBUTTONDOWN], 'HC_ACTION on the take');
        queue.post({ hwnd: 0, message: WM_LBUTTONDOWN, wParam: 1, lParam: 0, x, y });
        refuse = true;
        // What is taken instead is the window's paint: the press is gone.
        fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
        assert.notEqual(memory.u32(MSG_BUFFER + MSG.message), WM_LBUTTONDOWN,
            'a hook that answers nonzero takes the message away');
        assert.equal(shown.at(-1)?.[0], 0, 'asked on the take');
        queue.post({ hwnd, message: WM_KEYDOWN, wParam: 0x41, lParam: 0x001e0001 });
        const before = shown.length;
        assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
        assert.equal(shown.length, before, 'a key is not the mouse hook\'s');
    });

test('a hook that sets off what it hooks is passed over past a depth, and that goes on', ()=>{
    // Wine's dialog.c msgbox_hook_proc clicks a button from HCBT_ACTIVATE, and
    // the button's focus activates the window again: without a floor the
    // thread recurses until its stack is gone.
    /** @type {any} */
    let fns = null;
    /** @type {any} */
    let memory = null;
    let entered = 0;
    /** @type {number[]} */
    const made = [];
    // Fifty windows made, each with its structures on a heap that never reuses.
    /** @param {number} _entry @param {number[]} args */
    const hookReply = (_entry, args)=>{
        if (args[0] === HCBT_CREATEWND && entered < 100)
        {
            entered++;
            made.push(createWindow(fns, memory));
        }
        return 0;
    };
    const built = setup({ heap: true, memorySize: 0x20000, hookReply });
    ({ fns, memory } = built);
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 1]);

    assert.notEqual(createWindow(fns, memory), 0, 'the window is made');
    assert.equal(entered, 25, 'the hook ran 25 deep and no deeper');
    assert.ok(made.every(hwnd=>hwnd !== 0), 'every window it set off was made');

    entered = 0;
    made.length = 0;
    createWindow(fns, memory);
    assert.equal(entered, 25, 'and the depth is given back once the calls return');
});

test('a CBT hook answering non-zero refuses the window before WM_CREATE', ()=>{
    const { memory, fns, dispatched } = setup({ heap: true, hookReply: ()=>1 });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 1]);

    const hwnd = createWindow(fns, memory);
    assert.equal(hwnd, 0);
    assert.deepEqual(dispatched, [], 'the procedure never hears of a window the hook refused');
});

test('a hook that answers late leaves a promise, and the creation follows it', async()=>{
    /** @type {(value: number) => void} */
    let answer = ()=>{};
    const pending = new Promise(resolve=>{
        answer = resolve;
    });
    const { memory, fns, dispatched } = setup({ heap: true, hookReply: ()=>pending });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 1]);

    const result = createWindow(fns, memory);
    assert.equal(typeof result.then, 'function');
    assert.deepEqual(dispatched, [], 'not yet');
    answer(0);
    assert.notEqual(await result, 0);
    assert.deepEqual(/** @type {any[]} */ (dispatched).map(m=>m.message),
        [WM_GETMINMAXINFO, WM_NCCREATE, WM_NCCALCSIZE, WM_CREATE]);
});

test('the newest hook is called first and reaches the older through CallNextHookEx', ()=>{
    const { memory, fns, called } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const older = fns.SetWindowsHookExA.handler([WH_CBT, OLDER_HOOK_PROC, HINSTANCE, 1]);
    const newer = fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 1]);

    createWindow(fns, memory);
    assert.deepEqual(called.map(call=>call.entry), [HOOK_PROC]);

    assert.equal(fns.CallNextHookEx.handler([newer, HCBT_CREATEWND, 0x40, 0x50]), 0);
    assert.deepEqual(called.at(-1), { entry: OLDER_HOOK_PROC, args: [HCBT_CREATEWND, 0x40, 0x50],
        thread: THREAD });
    assert.equal(fns.CallNextHookEx.handler([older, HCBT_CREATEWND, 0x40, 0x50]), 0,
        'the last in the chain has nobody to pass to');
    assert.equal(called.length, 2);

    assert.equal(fns.UnhookWindowsHookEx.handler([newer]), 1);
    assert.equal(fns.UnhookWindowsHookEx.handler([newer]), 0, 'and not twice');
    createWindow(fns, memory);
    assert.equal(called.at(-1)?.entry, OLDER_HOOK_PROC, 'the older is the newest now');
});

test('a hook set for one thread hears that thread alone, and one set for none every thread', ()=>{
    const main = { id: 1, name: 'main' };
    const other = { id: 2, name: 'thread-2' };
    const caller = { current: /** @type {unknown} */ (main) };
    const { memory, fns, called } = setup({ heap: true, caller });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const local = fns.SetWindowsHookExA.handler([WH_CBT, OLDER_HOOK_PROC, 0, main.id]);
    const global = fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 0]);

    caller.current = other;
    createWindow(fns, memory);
    assert.deepEqual(called.map(call=>call.entry), [HOOK_PROC], 'the global hook alone');
    assert.equal(fns.CallNextHookEx.handler([global, HCBT_CREATEWND, 0x40, 0x50]), 0);
    assert.equal(called.length, 1, 'the next in the chain is the main thread\'s own');

    caller.current = main;
    createWindow(fns, memory);
    assert.equal(called.at(-1)?.entry, OLDER_HOOK_PROC,
        'a thread\'s own hooks come before the global ones, however new');
    fns.CallNextHookEx.handler([local, HCBT_CREATEWND, 0x40, 0x50]);
    assert.equal(called.at(-1)?.entry, HOOK_PROC, 'and pass on to them');
    const count = called.length;
    assert.equal(fns.CallNextHookEx.handler([global, HCBT_CREATEWND, 0x40, 0x50]), 0);
    assert.equal(called.length, count, 'the last global hook ends the chain');
});

test('a window its CBT hook hears of is not yet among its siblings', ()=>{
    // win.c's cbt_hook_proc: at HCBT_CREATEWND neither GW_HWNDPREV nor
    // GW_HWNDNEXT names a window, and FindWindowEx does not find it.
    const GW_HWNDNEXT = 2;
    const GW_HWNDPREV = 3;
    /** @type {any} */
    let table = null;
    /** @type {number[][]} */
    const seen = [];
    const { memory, fns } = setup({
        heap: true,
        hookReply: (entry, args)=>{
            if (args[0] === HCBT_CREATEWND)
            {
                seen.push([table.GetWindow.handler([args[1], GW_HWNDNEXT]),
                    table.GetWindow.handler([args[1], GW_HWNDPREV]),
                    table.FindWindowExA.handler([0, 0, CLASS_NAME, 0])]);
            }
            return 0;
        },
    });
    table = fns;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const first = createWindow(fns, memory);
    fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 0]);
    const second = createWindow(fns, memory);
    const child = createWindow(fns, memory, { style: WS_CHILD, parent: first });
    createWindow(fns, memory, { style: WS_CHILD, parent: first });
    assert.deepEqual(seen, [[0, 0, first], [0, 0, first], [0, 0, first]]);
    assert.equal(fns.GetWindow.handler([second, GW_HWNDNEXT]), first, 'and then it is');
    assert.notEqual(fns.GetWindow.handler([child, GW_HWNDNEXT]), 0);
});

test('a CBT hook hears a window activated, focused, commanded and destroyed, and can forbid '
    + 'each', ()=>{
    const WM_ACTIVATE = 0x0006;
    /** @type {any} */
    let table = null;
    const { memory, fns, called, dispatched } = setup({
        heap: true,
        hookReply: (entry, args)=>(args[0] === HCBT_DESTROYWND || args[0] === HCBT_SYSCOMMAND
            ? 1 : 0),
        // The procedure leaves WM_ACTIVATE to DefWindowProc, which focuses
        // the window activated.
        reply: message=>(message.message === WM_ACTIVATE ? table.DefWindowProcA.handler(
            [message.hwnd, message.message, message.wParam, message.lParam]) : 0x1234),
    });
    table = fns;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 0]);

    // The focus asked for, the activation that comes first, and the focus
    // DefWindowProc's WM_ACTIVATE gives the window on its way (msg.c
    // WmSetFocus_1).
    fns.SetFocus.handler([hwnd]);
    assert.deepEqual(called.map(call=>call.args[0]), [HCBT_SETFOCUS, HCBT_ACTIVATE, HCBT_SETFOCUS]);
    assert.equal(called[0].args[1], hwnd);
    assert.equal(called[1].args[1], hwnd);
    assert.equal(memory.u32(called[1].args[2] + 4), 0, 'nothing was active before it');

    called.length = 0;
    const SC_CLOSE = 0xf060;
    assert.equal(fns.DefWindowProcA.handler([hwnd, 0x0112, SC_CLOSE, 0]), 0);
    assert.deepEqual(called.map(call=>call.args.slice(0, 2)), [[HCBT_SYSCOMMAND, SC_CLOSE]]);
    assert.equal(dispatched.some(m=>m.message === WM_CLOSE), false, 'the command was forbidden');

    called.length = 0;
    assert.equal(fns.DestroyWindow.handler([hwnd]), 0);
    assert.deepEqual(called.map(call=>call.args.slice(0, 2)), [[HCBT_DESTROYWND, hwnd]]);
    assert.equal(fns.IsWindow.handler([hwnd]), 1, 'and the window is kept');
});

test('a hook of a type that is never called says so once, and is still installed', ()=>{
    const { memory, fns, called, divergences } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    // WH_CALLWNDPROC: keyboard, mouse and GetMessage hooks are called now.
    assert.notEqual(fns.SetWindowsHookExA.handler([4, HOOK_PROC, HINSTANCE, 1]), 0);
    assert.equal(divergences.length, 1);
    assert.match(divergences[0], /SetWindowsHookEx: hook type 4/);
    createWindow(fns, memory);
    assert.deepEqual(called, []);
    assert.equal(fns.SetWindowsHookExA.handler([WH_CBT, 0, HINSTANCE, 1]), 0,
        'no procedure is no hook');
});

test('the hook functions declare the stack they pop', ()=>{
    const { fns } = setup();
    assert.equal(argBytesOf(fns.SetWindowsHookExA), 16);
    assert.equal(argBytesOf(fns.UnhookWindowsHookEx), 4);
    assert.equal(argBytesOf(fns.CallNextHookEx), 16);
});

// --- what is waiting, without pumping for it ---

test('GetQueueStatus reports what is waiting in the high word and what is new in the low', ()=>{
    const { fns, queue } = setup();
    assert.equal(fns.GetQueueStatus.handler([QS_ALLINPUT]), 0, 'an empty queue is nothing');

    queue.post({ hwnd: 0x40, message: WM_LBUTTONDOWN, wParam: 0, lParam: 0 });
    const first = fns.GetQueueStatus.handler([QS_ALLINPUT]) >>> 0;
    assert.equal(first >>> 16 & QS_MOUSEBUTTON, QS_MOUSEBUTTON, 'a click is waiting');
    assert.equal(first & QS_MOUSEBUTTON, QS_MOUSEBUTTON, 'and it is news');

    const again = fns.GetQueueStatus.handler([QS_ALLINPUT]) >>> 0;
    assert.equal(again >>> 16 & QS_MOUSEBUTTON, QS_MOUSEBUTTON, 'still waiting');
    assert.equal(again & 0xffff, 0, 'and no longer news');

    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(fns.GetQueueStatus.handler([QS_ALLINPUT]), 0,
        'once it has been taken there is nothing waiting at all');
});

test('GetQueueStatus answers only about the classes it was asked about', ()=>{
    const { fns, queue } = setup();
    queue.post({ hwnd: 0x40, message: WM_KEYDOWN, wParam: 0x41, lParam: 0 });
    queue.post({ hwnd: 0, message: WM_USER, wParam: 0, lParam: 0 });

    // The mask is the whole point of the call for a playback loop: it asks about
    // input and must not be woken by its own posted work.
    const input = fns.GetQueueStatus.handler([QS_INPUT]) >>> 0;
    assert.equal(input >>> 16, QS_KEY);
    const posts = fns.GetQueueStatus.handler([QS_POSTMESSAGE]) >>> 0;
    assert.equal(posts >>> 16, QS_POSTMESSAGE);
});

test('GetInputState says whether a key or a click is waiting, and is not a look', ()=>{
    const { fns, queue } = setup();
    assert.equal(argBytesOf(fns.GetInputState), 0);
    assert.equal(fns.GetInputState.handler(), 0, 'an empty queue');
    queue.post({ hwnd: 0, message: WM_USER, wParam: 0, lParam: 0 });
    assert.equal(fns.GetInputState.handler(), 0, 'a posted message is not input');

    queue.post({ hwnd: 0x40, message: WM_LBUTTONDOWN, wParam: 0, lParam: 0 });
    assert.equal(fns.GetInputState.handler(), 1, 'a click is');
    assert.equal(fns.GetQueueStatus.handler([QS_MOUSEBUTTON]) & QS_MOUSEBUTTON, QS_MOUSEBUTTON,
        'and it is still news to GetQueueStatus');

    const keys = setup();
    keys.queue.post({ hwnd: 0x40, message: WM_KEYDOWN, wParam: 0x41, lParam: 0 });
    assert.equal(keys.fns.GetInputState.handler(), 1, 'so is a key');
});

test('GetQueueStatus and the thread post pop the stack they were pushed', ()=>{
    const { fns } = setup();
    assert.equal(argBytesOf(fns.GetQueueStatus), 4);
    assert.equal(argBytesOf(fns.PostThreadMessageA), 16);
});

test('a message posted to a thread is taken by a retrieval that named no window', ()=>{
    const { fns, memory, queue } = setup({ threadExists: id=>id === 0x88 });
    memory.fill(MSG_BUFFER, MSG.SIZE / 4);

    assert.equal(fns.PostThreadMessageA.handler([0x88, WM_USER, 7, 9]), 1);
    assert.equal(queue.depth(), 1);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.hwnd), 0, 'a thread message has no window');
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_USER);
    assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 7);
    assert.equal(memory.u32(MSG_BUFFER + MSG.lParam), 9);
});

test('a thread message is not handed to a retrieval that named a window', ()=>{
    const { fns, hwnd, queue } = withWindow();
    assert.equal(fns.PostThreadMessageA.handler([0x88, WM_USER, 0, 0]), 1);

    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, hwnd, 0, 0, PM_REMOVE]), 0,
        'a filter naming a window skips thread messages, as Windows documents');
    assert.equal(queue.depth(), 1, 'and leaves the message where it was');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
});

test('a window\'s messages wait for the thread that made it, and a thread\'s for that thread', ()=>{
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (worker) };
    const { fns, memory } = setup({ caller, threadExists: id=>id === 1 || id === 2 });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    assert.equal(fns.GetWindowThreadProcessId.handler([hwnd, 0]), worker.id,
        'the thread that made it, whoever asks');

    caller.current = main;
    assert.equal(fns.GetWindowThreadProcessId.handler([hwnd, 0]), worker.id);
    assert.equal(fns.PostMessageA.handler([hwnd, WM_USER, 1, 0]), 1);
    assert.equal(fns.PostThreadMessageA.handler([worker.id, WM_USER + 1, 0, 0]), 1);
    assert.equal(fns.PostMessageA.handler([0, WM_USER + 2, 0, 0]), 1, 'the poster\'s own');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_USER + 2);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0,
        'the other thread\'s are not the main thread\'s to take');
    assert.equal(fns.GetQueueStatus.handler([QS_POSTMESSAGE]), 0);

    caller.current = worker;
    assert.equal(fns.GetQueueStatus.handler([QS_POSTMESSAGE]) >>> 16, QS_POSTMESSAGE);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_USER);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_USER + 1);
});

test('PostQuitMessage ends the loop of the thread that posted it', ()=>{
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (main) };
    const { fns, memory } = setup({ caller });
    fns.PostQuitMessage.handler([4]);

    caller.current = worker;
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0);
    caller.current = main;
    assert.equal(fns.GetMessageA.handler([MSG_BUFFER, 0, 0, 0]), 0);
    assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 4);
});

test('a window ends with the thread that made it, and what was posted to it goes too', ()=>{
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (worker) };
    const { fns, memory, queue, dispatched } = setup({ caller });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    const child = createWindow(fns, memory, { style: WS_CHILD, parent: hwnd });
    fns.PostMessageA.handler([hwnd, WM_USER, 0, 0]);

    caller.current = main;
    worker.state = 'terminated';
    const told = dispatched.length;
    assert.equal(fns.IsWindow.handler([hwnd]), 0);
    assert.equal(fns.IsWindow.handler([child]), 0, 'and its children with it');
    assert.equal(queue.depth(), 0);
    assert.equal(dispatched.length, told, 'no procedure is told: its thread is gone');
});

test('SendMessage to another thread\'s window waits for that thread to take it', async()=>{
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (worker) };
    /** @type {any} */
    let table = null;
    /** @type {number[]} */
    const flags = [];
    const context = setup({
        caller,
        reply: message=>{
            if (message.message === WM_USER)
            {
                flags.push(table.InSendMessageEx.handler([0]));
                assert.equal(table.ReplyMessage.handler([7]), 1);
                flags.push(table.InSendMessageEx.handler([0]));
            }
            if (message.message === WM_USER + 1)
            {
                flags.push(table.InSendMessageEx.handler([0]));
            }
            return 0x1234;
        },
    });
    const { fns, memory, dispatched, tick } = context;
    table = fns;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);

    caller.current = main;
    const answer = fns.SendMessageA.handler([hwnd, WM_USER, 1, 2]);
    assert.ok(answer instanceof Promise, 'the sender waits');
    assert.equal(dispatched.some(m=>m.message === WM_USER), false, 'and nothing has run yet');
    assert.equal(fns.GetQueueStatus.handler([QS_SENDMESSAGE]), 0, 'it is not the main thread\'s');

    caller.current = worker;
    assert.equal(fns.GetQueueStatus.handler([QS_SENDMESSAGE]),
        (QS_SENDMESSAGE << 16 | QS_SENDMESSAGE) >>> 0);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0,
        'a look runs what was sent, and has nothing posted to hand back');
    const ran = dispatched.find(m=>m.message === WM_USER);
    assert.equal(ran?.thread, worker, 'on the thread that made the window');
    assert.deepEqual(flags, [ISMEX_SEND, ISMEX_SEND | ISMEX_REPLIED]);
    await tick();
    await tick();
    assert.equal(await answer, 7, 'the answer ReplyMessage gave');

    assert.equal(fns.SendMessageA.handler([hwnd, WM_USER + 1, 0, 0]), 0x1234,
        'a send to its own window runs at once');
    assert.equal(flags.at(-1), ISMEX_NOSEND, 'and is no message from another thread');
    assert.equal(fns.ReplyMessage.handler([0]), 0);
});

test('a thread inside a modal loop answers what another thread sends its windows', async()=>{
    // The dialog manager's loop is GetMessage, and GetMessage runs what other
    // threads sent before it looks for anything posted. A worker that tells
    // the progress bar of a thread sitting in its wizard waits on that thread
    // to take the send; a loop that never took it held both threads for ever.
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (main) };
    // TRUE to WM_NCCREATE, or the window is refused.
    const { fns, memory, tick } = setup({ caller, heap: true,
        reply: message=>(message.message === WM_USER ? 0x55 : message.message === WM_NCCREATE) });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    const box = fns.MessageBoxA.handler([hwnd, 0, 0, 0]);
    assert.ok(box instanceof Promise, 'the main thread is in the box\'s loop');

    caller.current = worker;
    const answer = fns.SendMessageA.handler([hwnd, WM_USER, 0, 0]);
    assert.ok(answer instanceof Promise, 'and the worker waits on it');
    const answered = { value: /** @type {unknown} */ (null) };
    answer.then((/** @type {unknown} */ value)=>{
        answered.value = value;
    });
    for (let turn = 0; turn < 20; turn++)
    {
        await tick();
    }
    assert.equal(answered.value, 0x55, 'answered from inside the modal loop');
});

test('SetWindowText and SetDlgItemText to another thread\'s window wait for that thread to'
    + ' run its procedure', async()=>{
    // An installer's worker thread writes the progress text of the wizard its
    // main thread made. The control is subclassed by a skin that keeps what
    // it paints with on the thread that made it: run on the worker, it found
    // nothing and the page was left unpainted.
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (main) };
    const { fns, memory, dispatched, tick } = setup({ caller });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const dialog = createWindow(fns, memory);
    const control = createWindow(fns, memory, { style: WS_CHILD, parent: dialog, menu: 0x5aa });
    memory.putString(TEXT_BUFFER, 'Copying new files');
    const WM_SETTEXT = 0x000c;

    caller.current = worker;
    for (const [call, args, target] of /** @type {const} */ ([
        ['SetWindowTextA', [dialog, TEXT_BUFFER], dialog],
        ['SetDlgItemTextA', [dialog, 0x5aa, TEXT_BUFFER], control],
    ]))
    {
        const told = dispatched.length;
        const answer = fns[call].handler([...args]);
        assert.ok(answer instanceof Promise, `${call}: the worker waits`);
        assert.equal(dispatched.length, told, `${call}: and nothing has run on it`);

        caller.current = main;
        fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
        const ran = dispatched.slice(told).find(m=>m.message === WM_SETTEXT);
        assert.equal(ran?.hwnd, target, `${call}: WM_SETTEXT reached the window`);
        assert.equal(ran?.thread, main, `${call}: on the thread that made it`);
        caller.current = worker;
        await tick();
        await tick();
        assert.equal(await answer, 1);
    }
});

test('a message box a worker raises over another thread\'s window is shown as the worker\'s,'
    + ' whoever is on the processor by then', async()=>{
    // Disabling the owner waits for the owner's thread to take WM_ENABLE, and
    // by the time the box is shown the thread on the processor is that one.
    // Shown as that thread's, the activation it sends was started on it in
    // the middle of its own loop, which then had nothing to go back to.
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (main) };
    const WM_ENABLE = 0x000a, WM_ACTIVATE = 0x0006;
    const { fns, memory, dispatched, tick } = setup({ caller, heap: true,
        reply: message=>message.message === WM_NCCREATE });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const owner = createWindow(fns, memory, { style: WS_VISIBLE });

    caller.current = worker;
    const answer = fns.MessageBoxA.handler([owner, 0, 0, 0]);
    assert.ok(answer instanceof Promise, 'the worker waits on the owner\'s thread');
    caller.current = main;
    const told = dispatched.length;
    for (let turn = 0; turn < 20 && !dispatched.slice(told).some(m=>m.message === WM_ACTIVATE);
        turn++)
    {
        fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
        await tick();
    }
    const enabled = dispatched.slice(told).find(m=>m.message === WM_ENABLE);
    assert.equal(enabled?.thread, main, 'WM_ENABLE was taken by the owner\'s thread');
    const activation = dispatched.slice(told)
        .filter(m=>m.hwnd === owner && (m.message === WM_NCACTIVATE || m.message === WM_ACTIVATE));
    assert.ok(activation.length > 0, 'the owner was told it lost the activation');
    assert.deepEqual([...new Set(activation.map(m=>m.thread))], [main],
        'on the owner\'s thread, from its queue: the worker raising the box runs none of it');
    // And the box is the worker's, its controls too: the worker's modal loop
    // takes their WM_PAINT, which a box of the owner's thread never had.
    const box = activation.find(m=>m.message === WM_ACTIVATE)?.lParam ?? 0;
    const GW_CHILD = 5;
    const control = fns.GetWindow.handler([box, GW_CHILD]);
    assert.notEqual(control, 0);
    assert.deepEqual([box, control].map(hwnd=>fns.GetWindowThreadProcessId.handler([hwnd, 0])),
        [worker.id, worker.id]);
});

test('activation and the focus moved off another thread\'s window are told on that thread,'
    + ' and the thread that moved them does not wait', ()=>{
    // A splash screen's thread took the foreground from a game's window while
    // the game drew; the game's WM_KILLFOCUS -- a device reset -- ran on the
    // splash screen's thread, beside the game's own thread drawing with that
    // device, and the next frame drew with a surface the reset had released.
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (worker) };
    const WM_SETFOCUS = 0x0007, WM_KILLFOCUS = 0x0008, WM_ACTIVATE = 0x0006;
    const { fns, memory, dispatched, divergences } = setup({ caller, heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const theirs = createWindow(fns, memory, { style: WS_VISIBLE });
    fns.SetFocus.handler([theirs]);
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);

    caller.current = main;
    const told = dispatched.length;
    // Shown, it is activated, and the focus goes with it.
    const ours = createWindow(fns, memory, { style: WS_VISIBLE });
    fns.SetFocus.handler([ours]);
    const now = dispatched.slice(told);
    assert.ok(now.some(m=>m.hwnd === ours && m.message === WM_SETFOCUS && m.thread === main),
        'the mover\'s own window hears at once');
    assert.ok(!now.some(m=>m.hwnd === theirs), 'the other thread\'s window hears nothing yet');

    caller.current = worker;
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    const taken = dispatched.slice(told).filter(m=>m.hwnd === theirs);
    assert.ok(taken.some(m=>m.message === WM_KILLFOCUS), 'WM_KILLFOCUS, from its queue');
    assert.ok(taken.some(m=>m.message === WM_ACTIVATE && (m.wParam & 0xffff) === 0),
        'and WM_ACTIVATE(WA_INACTIVE)');
    assert.deepEqual([...new Set(taken.map(m=>m.thread))], [worker], 'on its own thread');
    assert.ok(!divergences.some(text=>text.startsWith('SendMessage:')),
        'nothing ran on a thread that is not the window\'s');

    // Made the foreground window from the other thread, it is not brought
    // to the top by a SetWindowPos run on the mover: that would wait for its
    // thread, which may be waiting for the mover (win.c
    // test_SetForegroundWindow's set_foreground_thread).
    caller.current = main;
    const before = dispatched.length;
    assert.equal(fns.SetForegroundWindow.handler([theirs]), 1);
    assert.ok(!dispatched.slice(before).some(m=>m.hwnd === theirs),
        'none of its procedure ran on the mover');
});

test('SendNotifyMessage leaves another thread\'s window a message and does not wait', ()=>{
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (worker) };
    const { fns, memory, dispatched, queue } = setup({ caller });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);

    assert.equal(fns.SendNotifyMessageA.handler([hwnd, WM_USER, 0, 0]), 1);
    assert.equal(dispatched.at(-1)?.message, WM_USER, 'to its own window it is a send');
    assert.equal(queue.depth(), 0, 'and nothing is posted');

    caller.current = main;
    assert.equal(fns.SendNotifyMessageA.handler([hwnd, WM_USER + 1, 0, 0]), 1, 'at once');
    assert.notEqual(dispatched.at(-1)?.message, WM_USER + 1);
    caller.current = worker;
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    assert.equal(dispatched.at(-1)?.message, WM_USER + 1);
    assert.equal(fns.SendNotifyMessageA.handler([0x9999, WM_USER, 0, 0]), 0, 'no window');
});

test('AttachThreadInput joins two threads with queues, and refuses one without', ()=>{
    // input.c's test_AttachThreadInput: a thread that has made no window and
    // looked at no queue has none to attach, and neither has a thread that
    // does not exist; a thread is not attached to itself.
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (main) };
    const { fns, memory, errors } = setup({ caller, threadExists: id=>id === 1 || id === 2 });
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    assert.equal(fns.AttachThreadInput.handler([1, 2, 1]), 0, 'the worker has no queue yet');
    assert.equal(errors.at(-1), ERROR_INVALID_PARAMETER);

    caller.current = worker;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    createWindow(fns, memory);
    assert.equal(fns.AttachThreadInput.handler([1, 2, 1]), 1);
    assert.equal(fns.AttachThreadInput.handler([2, 1, 0]), 1);
    assert.equal(fns.AttachThreadInput.handler([2, 2, 1]), 0, 'not to itself');
    assert.equal(fns.AttachThreadInput.handler([2, 7, 1]), 0, 'nor to nobody');
});

test('DefWindowProc(WM_ACTIVATE) focuses a window still active, and nothing once activation '
    + 'moved on', ()=>{
    // A window activated takes the focus from its default procedure. One
    // that hears it late, from its thread's queue after another was
    // activated, takes nothing back.
    const { fns, memory } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const first = createWindow(fns, memory, { style: WS_VISIBLE });
    const second = createWindow(fns, memory, { style: WS_VISIBLE });
    fns.SetFocus.handler([0]);
    fns.DefWindowProcA.handler([second, 0x0006, 1, 0]);
    assert.equal(fns.GetFocus.handler(), second, 'the active one takes the focus');
    fns.DefWindowProcA.handler([first, 0x0006, 1, 0]);
    assert.equal(fns.GetActiveWindow.handler(), second, 'the stale one changes nothing');
    assert.equal(fns.GetFocus.handler(), second);
});

test('threads attached through a third share their active window', ()=>{
    // input.c test_AttachThreadInput: main attached to thread 1 and thread 1
    // to thread 2 share one input state, so main may activate thread 2's
    // window and reads it back.
    const threads = [1, 2, 3].map(id=>({ id, name: `thread-${id}`, state: 'running' }));
    const caller = { current: /** @type {unknown} */ (threads[2]) };
    const { fns, memory } = setup({ caller, threadExists: id=>id >= 1 && id <= 3 });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const theirs = createWindow(fns, memory, { style: WS_VISIBLE });
    caller.current = threads[1];
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    caller.current = threads[0];
    createWindow(fns, memory, { style: WS_VISIBLE });
    assert.equal(fns.SetActiveWindow.handler([theirs]), 0, 'not attached: refused');
    assert.equal(fns.AttachThreadInput.handler([1, 2, 1]), 1);
    assert.equal(fns.AttachThreadInput.handler([2, 3, 1]), 1);
    fns.SetActiveWindow.handler([theirs]);
    assert.equal(fns.GetActiveWindow.handler(), theirs);
});

test('a thread calling AttachThreadInput has a queue by calling it', ()=>{
    // input.c test_AttachThreadInput_thread: the thread attaches the main
    // thread to itself before it makes any window.
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (main) };
    const { fns } = setup({ caller, threadExists: id=>id === 1 || id === 2 });
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    caller.current = worker;
    assert.equal(fns.AttachThreadInput.handler([1, 2, 1]), 1);
});

test('the active window and the focus are the thread\'s: another thread reads NULL until '
    + 'AttachThreadInput joins them', async()=>{
    // input.c's test_attach_input. A setup's main thread made its wizard
    // while a please-wait dialog of its worker thread was active: asked for
    // the active window to own it, it was handed the worker's dialog, and the
    // wizard went when the dialog closed.
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (worker) };
    const { fns, memory } = setup({ caller, threadExists: id=>id === 1 || id === 2 });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const dialog = createWindow(fns, memory, { style: WS_VISIBLE });
    await fns.SetActiveWindow.handler([dialog]);
    await fns.SetFocus.handler([dialog]);
    assert.equal(fns.GetActiveWindow.handler(), dialog, 'its own thread reads it');
    assert.equal(fns.GetFocus.handler(), dialog);

    caller.current = main;
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    assert.equal(fns.GetActiveWindow.handler(), 0, 'another thread\'s active window is not');
    assert.equal(fns.GetFocus.handler(), 0);
    assert.equal(fns.AttachThreadInput.handler([1, 2, 1]), 1);
    assert.equal(fns.GetActiveWindow.handler(), dialog, 'joined, it is');
    assert.equal(fns.GetFocus.handler(), dialog);
    assert.equal(fns.AttachThreadInput.handler([1, 2, 0]), 1);
    assert.equal(fns.GetActiveWindow.handler(), 0, 'parted, it is not again');
});

test('a thread without the activation makes its own window active and leaves the foreground'
    + ' (ddraw test_window_style)', async()=>{
    // The test's second thread has the foreground window; the main thread's
    // SetActiveWindow makes its window active to it alone, which hears so as
    // a window that is not the foreground one.
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (worker) };
    const { fns, memory, dispatched } = setup({ caller,
        threadExists: id=>id === 1 || id === 2 });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const foreground = createWindow(fns, memory, { style: WS_VISIBLE });
    await fns.SetActiveWindow.handler([foreground]);
    caller.current = main;
    // Hidden: a window made visible would take the activation as it appears.
    const mine = createWindow(fns, memory);
    const other = createWindow(fns, memory);
    dispatched.length = 0;
    assert.equal(await fns.SetActiveWindow.handler([mine]), 0, 'no window of its own before');
    assert.deepEqual(dispatched.map(({ hwnd, message, wParam, lParam })=>
        [hwnd, message, wParam & 0xffff, lParam]), [[mine, 0x0086, 0, 0], [mine, 0x0006, 1, 0]],
    'WM_NCACTIVATE as not the foreground window, then WM_ACTIVATE');
    assert.equal(fns.GetActiveWindow.handler(), mine, 'active to its thread');
    assert.equal(fns.GetForegroundWindow.handler(), foreground, 'the foreground stays');
    dispatched.length = 0;
    assert.equal(await fns.SetActiveWindow.handler([other]), mine, 'the one before answered');
    assert.deepEqual(dispatched.map(({ hwnd, message, wParam })=>[hwnd, message, wParam & 0xffff]),
        [[mine, 0x0086, 0], [mine, 0x0006, 0], [other, 0x0086, 0], [other, 0x0006, 1]]);
    caller.current = worker;
    assert.equal(fns.GetActiveWindow.handler(), foreground, 'the other thread keeps its own');

    caller.current = main;
    await fns.SetForegroundWindow.handler([mine]);
    assert.equal(fns.GetActiveWindow.handler(), mine, 'with the activation, the run\'s');
    assert.equal(fns.GetForegroundWindow.handler(), mine);
});

test('PostThreadMessageA refuses a thread that does not exist, and says why', ()=>{
    const { fns, queue, errors } = setup({ threadExists: id=>id === 0x88 });
    assert.equal(fns.PostThreadMessageA.handler([0x99, WM_USER, 0, 0]), 0);
    assert.equal(queue.depth(), 0, 'and queues nothing for nobody to find');
    assert.deepEqual(errors, [ERROR_INVALID_THREAD_ID]);
});

// --- raw input ---

const WM_INPUT = 0x00ff;
const RID_INPUT = 0x10000003;
const RID_HEADER = 0x10000005;
const RIDEV_REMOVE = 0x0001;
const RIDEV_INPUTSINK = 0x0100;
const RIM_INPUT = 0;
const RIM_INPUTSINK = 1;
const RAWINPUTDEVICE_SIZE = 12;
const RAWINPUTHEADER_SIZE = 16;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INSUFFICIENT_BUFFER = 122;
const DEVICES = 0x11400;
const COUNT = 0x11500;
const RAW = 0x11600;

/**
 * @param {ReturnType<typeof fakeMemory>} memory
 * @param {[number, number, number, number][]} devices  page, usage, flags, target
 */
function putDevices(memory, devices){
    devices.forEach(([page, usage, flags, target], index)=>{
        memory.putU32s(DEVICES + index * RAWINPUTDEVICE_SIZE,
            [(usage << 16 | page) >>> 0, flags, target]);
    });
    return devices.length;
}

/** @param {ReturnType<typeof fakeMemory>} memory @param {number} at */
const u16 = (memory, at)=>memory.u32(at) & 0xffff;

test('RegisterRawInputDevices checks its devices, and the registered list is ordered', ()=>{
    // user32's input tests: no devices or a cbSize of 0 is ERROR_INVALID_PARAMETER;
    // the registered list is counted with a null buffer, refused for a count of
    // 0, too small with ERROR_INSUFFICIENT_BUFFER and the count needed, and
    // comes back ordered by usage; RIDEV_INPUTSINK needs a window and
    // RIDEV_REMOVE must not name one.
    const HID_USAGE_GENERIC_JOYSTICK = 0x04;
    const HID_USAGE_GENERIC_GAMEPAD = 0x05;
    const { fns, memory, hwnd, errors } = withWindow({ style: WS_VISIBLE });
    const count = putDevices(memory, [[1, HID_USAGE_GENERIC_GAMEPAD, 0, 0],
        [1, HID_USAGE_GENERIC_JOYSTICK, 0, 0]]);
    const registered = (/** @type {number} */ buffer, /** @type {number} */ size)=>
        fns.GetRegisteredRawInputDevices.handler([buffer, COUNT, size]);

    assert.equal(fns.RegisterRawInputDevices.handler([0, 0, 0]), 0);
    assert.equal(fns.RegisterRawInputDevices.handler([DEVICES, count, 0]), 0);
    assert.deepEqual(errors, [ERROR_INVALID_PARAMETER, ERROR_INVALID_PARAMETER]);
    assert.equal(fns.RegisterRawInputDevices.handler([DEVICES, count, RAWINPUTDEVICE_SIZE]), 1);

    errors.length = 0;
    assert.equal(fns.GetRegisteredRawInputDevices.handler([0, 0, 0]), 0xffffffff);
    assert.equal(registered(0, 0), 0xffffffff);
    memory.putU32s(COUNT, [0]);
    assert.equal(registered(0, RAWINPUTDEVICE_SIZE), 0);
    assert.equal(memory.u32(COUNT), 2, 'counted');
    memory.putU32s(COUNT, [0]);
    assert.equal(registered(DEVICES, RAWINPUTDEVICE_SIZE), 0xffffffff);
    assert.equal(memory.u32(COUNT), 0);
    memory.putU32s(COUNT, [1]);
    assert.equal(registered(DEVICES, RAWINPUTDEVICE_SIZE), 0xffffffff);
    assert.equal(memory.u32(COUNT), 2, 'told how many it needs');
    assert.deepEqual(errors, [ERROR_INVALID_PARAMETER, ERROR_INVALID_PARAMETER,
        ERROR_INVALID_PARAMETER, ERROR_INSUFFICIENT_BUFFER]);
    memory.fill(DEVICES, 6);
    memory.putU32s(COUNT, [2]);
    assert.equal(registered(DEVICES, RAWINPUTDEVICE_SIZE), 2);
    assert.deepEqual([0, 12].map(at=>memory.u32(DEVICES + at)),
        [(HID_USAGE_GENERIC_JOYSTICK << 16 | 1) >>> 0, (HID_USAGE_GENERIC_GAMEPAD << 16 | 1) >>> 0],
        'ordered by usage, not by registration');

    errors.length = 0;
    putDevices(memory, [[1, 4, RIDEV_INPUTSINK, 0], [1, 5, RIDEV_INPUTSINK, 0]]);
    assert.equal(fns.RegisterRawInputDevices.handler([DEVICES, 2, RAWINPUTDEVICE_SIZE]), 0);
    putDevices(memory, [[1, 4, RIDEV_INPUTSINK, hwnd], [1, 5, RIDEV_INPUTSINK, hwnd]]);
    assert.equal(fns.RegisterRawInputDevices.handler([DEVICES, 2, RAWINPUTDEVICE_SIZE]), 1);
    putDevices(memory, [[1, 4, RIDEV_REMOVE, hwnd], [1, 5, RIDEV_REMOVE, hwnd]]);
    assert.equal(fns.RegisterRawInputDevices.handler([DEVICES, 2, RAWINPUTDEVICE_SIZE]), 0);
    assert.deepEqual(errors, [ERROR_INVALID_PARAMETER, ERROR_INVALID_PARAMETER]);
    putDevices(memory, [[1, 4, RIDEV_REMOVE, 0], [1, 5, RIDEV_REMOVE, 0]]);
    assert.equal(fns.RegisterRawInputDevices.handler([DEVICES, 2, RAWINPUTDEVICE_SIZE]), 1);
    memory.putU32s(COUNT, [0]);
    assert.equal(registered(0, RAWINPUTDEVICE_SIZE), 0);
    assert.equal(memory.u32(COUNT), 0, 'both removed');
});

test('DefRawInputProc answers 0 for a RAWINPUTHEADER\'s size and -1 for another, leaving the '
    + 'last error', ()=>{
    // input.c test_DefRawInputProc.
    const { fns, errors } = setup();
    assert.equal(fns.DefRawInputProc.handler([0, 0, RAWINPUTHEADER_SIZE]), 0);
    assert.equal(fns.DefRawInputProc.handler([0xcafe, 0xbeef, RAWINPUTHEADER_SIZE]), 0);
    assert.equal(fns.DefRawInputProc.handler([0, 0, RAWINPUTHEADER_SIZE - 1]), 0xffffffff);
    assert.equal(fns.DefRawInputProc.handler([0, 0, RAWINPUTHEADER_SIZE + 1]), 0xffffffff);
    assert.deepEqual(errors, []);
});

test('GetRawInputBuffer takes the queued reports end to end, as many as fit', ()=>{
    const RAWINPUT_MOUSE_SIZE = 40;
    const { fns, memory, hwnd, queue, service, errors } = withWindow({ style: WS_VISIBLE });
    fns.SetFocus.handler([hwnd]);
    putDevices(memory, [[1, 2, 0, hwnd]]);
    assert.equal(fns.RegisterRawInputDevices.handler([DEVICES, 1, RAWINPUTDEVICE_SIZE]), 1);

    memory.putU32s(COUNT, [0x100]);
    assert.equal(fns.GetRawInputBuffer.handler([RAW, COUNT, RAWINPUTHEADER_SIZE]), 0);
    assert.equal(memory.u32(COUNT), 0, 'nothing queued');
    assert.equal(fns.GetRawInputBuffer.handler([RAW, COUNT, 0]), 0xffffffff);
    assert.deepEqual(errors, [ERROR_INVALID_PARAMETER]);

    for (const dx of [1, 2, 3])
    {
        service.rawInput({ device: 'mouse', dx, dy: 0 });
    }
    assert.equal(fns.GetRawInputBuffer.handler([0, COUNT, RAWINPUTHEADER_SIZE]), 0);
    assert.equal(memory.u32(COUNT), RAWINPUT_MOUSE_SIZE, 'a null buffer asks the size');
    memory.putU32s(COUNT, [RAWINPUT_MOUSE_SIZE * 2 + 8]);
    assert.equal(fns.GetRawInputBuffer.handler([RAW, COUNT, RAWINPUTHEADER_SIZE]), 2);
    assert.deepEqual([RAW + 28, RAW + 40 + 28].map(at=>memory.u32(at)), [1, 2]);
    assert.equal(queue.depth(), 1, 'the two taken are off the queue');
    memory.putU32s(COUNT, [8]);
    assert.equal(fns.GetRawInputBuffer.handler([RAW, COUNT, RAWINPUTHEADER_SIZE]), 0xffffffff);
    assert.equal(memory.u32(COUNT), RAWINPUT_MOUSE_SIZE, 'too small even for one');
});

test('the raw input devices are a mouse and a keyboard, each with its name and its info', ()=>{
    // As documented for GetRawInputDeviceList and GetRawInputDeviceInfo: a
    // null list or buffer asks the count or size, too little room is -1 and
    // ERROR_INSUFFICIENT_BUFFER with the size, the name's size is in characters.
    const RIDI_DEVICENAME = 0x20000007;
    const RIDI_DEVICEINFO = 0x2000000b;
    const RIDI_PREPARSEDDATA = 0x20000005;
    const { fns, memory, errors } = setup();
    memory.putU32s(COUNT, [0]);
    assert.equal(fns.GetRawInputDeviceList.handler([0, COUNT, 8]), 0);
    assert.equal(memory.u32(COUNT), 2);
    assert.equal(fns.GetRawInputDeviceList.handler([RAW, COUNT, 4]), 0xffffffff);
    memory.putU32s(COUNT, [1]);
    assert.equal(fns.GetRawInputDeviceList.handler([RAW, COUNT, 8]), 0xffffffff);
    assert.equal(memory.u32(COUNT), 2);
    assert.equal(fns.GetRawInputDeviceList.handler([RAW, COUNT, 8]), 2);
    const [mouse, mouseType, keyboard, keyboardType] = [0, 4, 8, 12].map(at=>memory.u32(RAW + at));
    assert.deepEqual([mouseType, keyboardType], [0, 1], 'RIM_TYPEMOUSE, RIM_TYPEKEYBOARD');

    memory.putU32s(COUNT, [0]);
    assert.equal(fns.GetRawInputDeviceInfoA.handler([mouse, RIDI_DEVICENAME, 0, COUNT]), 0);
    const characters = memory.u32(COUNT);
    assert.equal(fns.GetRawInputDeviceInfoW.handler([mouse, RIDI_DEVICENAME, RAW, COUNT]),
        characters, 'the same count of characters, twice the bytes');
    assert.equal(memory.u32(RAW) & 0xffff, '\\'.charCodeAt(0));
    memory.putU32s(COUNT, [32]);
    assert.equal(fns.GetRawInputDeviceInfoA.handler([keyboard, RIDI_DEVICEINFO, RAW, COUNT]), 32);
    assert.deepEqual([0, 4, 8, 20, 24, 28].map(at=>memory.u32(RAW + at)), [32, 1, 4, 12, 3, 101]);
    memory.putU32s(COUNT, [8]);
    assert.equal(fns.GetRawInputDeviceInfoA.handler([mouse, RIDI_DEVICEINFO, RAW, COUNT]),
        0xffffffff);
    assert.equal(memory.u32(COUNT), 32);
    assert.equal(fns.GetRawInputDeviceInfoA.handler([mouse, RIDI_PREPARSEDDATA, 0, COUNT]), 0);
    assert.equal(memory.u32(COUNT), 0, 'a mouse has no preparsed data');
    assert.equal(fns.GetRawInputDeviceInfoA.handler([0x1234, RIDI_DEVICEINFO, RAW, COUNT]),
        0xffffffff);
    assert.equal(errors.at(-1), ERROR_INVALID_HANDLE);
});

test('GetRawInputData refuses a handle that names no input', ()=>{
    const { fns, memory, errors } = setup();
    memory.putU32s(COUNT, [0]);
    assert.equal(fns.GetRawInputData.handler([0, RID_INPUT, 0, COUNT, RAWINPUTHEADER_SIZE]),
        0xffffffff);
    assert.deepEqual(errors, [ERROR_INVALID_HANDLE]);
});

test('a registered mouse is posted WM_INPUT, and GetRawInputData reads the report', ()=>{
    // As documented for WM_INPUT and GetRawInputData: wParam says whether the
    // window was in the foreground, lParam is the handle, a null buffer asks
    // the size, RID_HEADER reads the RAWINPUTHEADER alone, and a RAWMOUSE
    // carries relative motion, button transitions and the wheel.
    const RI_MOUSE_LEFT_BUTTON_DOWN = 0x0001;
    const RI_MOUSE_WHEEL = 0x0400;
    const RAWINPUT_MOUSE_SIZE = 40;
    const { fns, memory, hwnd, queue, service, errors } = withWindow({ style: WS_VISIBLE });
    fns.SetFocus.handler([hwnd]);
    service.rawInput({ device: 'mouse', dx: 5, dy: -3 });
    assert.equal(queue.depth(), 0, 'nothing is posted for a device nobody registered');

    putDevices(memory, [[1, 2, 0, hwnd]]);
    assert.equal(fns.RegisterRawInputDevices.handler([DEVICES, 1, RAWINPUTDEVICE_SIZE]), 1);
    service.rawInput({ device: 'mouse', dx: 5, dy: -3 });
    assert.equal(fns.GetQueueStatus.handler([0x0400]) >>> 16, 0x0400, 'QS_RAWINPUT');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.deepEqual([MSG.hwnd, MSG.message, MSG.wParam].map(at=>memory.u32(MSG_BUFFER + at)),
        [hwnd, WM_INPUT, RIM_INPUT]);
    const handle = memory.u32(MSG_BUFFER + MSG.lParam);
    assert.notEqual(handle, 0);

    memory.putU32s(COUNT, [0]);
    assert.equal(fns.GetRawInputData.handler([handle, RID_INPUT, 0, COUNT, RAWINPUTHEADER_SIZE]),
        0, 'a null buffer asks the size');
    assert.equal(memory.u32(COUNT), RAWINPUT_MOUSE_SIZE);
    memory.fill(RAW, 10);
    assert.equal(fns.GetRawInputData.handler([handle, RID_INPUT, RAW, COUNT, RAWINPUTHEADER_SIZE]),
        RAWINPUT_MOUSE_SIZE);
    assert.deepEqual([0, 4, 8, 12].map(at=>memory.u32(RAW + at)),
        [0, RAWINPUT_MOUSE_SIZE, 0x00010041, 0],
        'RIM_TYPEMOUSE, its size, the listed mouse, RIM_INPUT');
    assert.deepEqual([16, 20, 24, 28, 32, 36].map(at=>memory.u32(RAW + at)),
        [0, 0, 0, 5, 0xfffffffd, 0], 'relative motion, no buttons');

    memory.putU32s(COUNT, [RAWINPUTHEADER_SIZE]);
    memory.fill(RAW, 10);
    assert.equal(fns.GetRawInputData.handler([handle, RID_HEADER, RAW, COUNT,
        RAWINPUTHEADER_SIZE]), RAWINPUTHEADER_SIZE);
    assert.equal(memory.u32(RAW + 16), UNTOUCHED, 'the header alone');
    assert.equal(fns.GetRawInputData.handler([handle, RID_INPUT, RAW, COUNT,
        RAWINPUTHEADER_SIZE]), 0xffffffff, 'a buffer too small for the report');
    assert.equal(fns.GetRawInputData.handler([handle, RID_INPUT, RAW, COUNT, 12]), 0xffffffff);
    assert.deepEqual(errors, [ERROR_INSUFFICIENT_BUFFER, ERROR_INVALID_PARAMETER]);

    service.rawInput({ device: 'mouse', button: 'left', down: true });
    service.rawInput({ device: 'mouse', wheel: -120 });
    memory.putU32s(COUNT, [RAWINPUT_MOUSE_SIZE]);
    /** @returns {number[]} usButtonFlags and usButtonData of the next report */
    const nextButtons = ()=>{
        fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
        fns.GetRawInputData.handler([memory.u32(MSG_BUFFER + MSG.lParam), RID_INPUT, RAW,
            COUNT, RAWINPUTHEADER_SIZE]);
        return [u16(memory, RAW + 20), u16(memory, RAW + 22)];
    };
    assert.deepEqual(nextButtons(), [RI_MOUSE_LEFT_BUTTON_DOWN, 0]);
    assert.deepEqual(nextButtons(), [RI_MOUSE_WHEEL, 0xff88], 'the wheel\'s signed delta');
});

test('a registered keyboard follows the focus, and only a sink hears it in the background', ()=>{
    // RAWINPUTDEVICE documents a null hwndTarget as the keyboard focus, and
    // RIDEV_INPUTSINK as input received while the window is not in the
    // foreground, with wParam RIM_INPUTSINK; a RAWKEYBOARD carries the make
    // code, RI_KEY_BREAK and RI_KEY_E0, the virtual key and the message.
    const RI_KEY_BREAK = 1;
    const RI_KEY_E0 = 2;
    const WM_KEYUP = 0x0101;
    const RAWINPUT_KEYBOARD_SIZE = 32;
    const { fns, memory, hwnd, queue, service } = withWindow({ style: WS_VISIBLE });
    const other = createWindow(fns, memory, { style: WS_VISIBLE });
    /** Moves the focus, dropping what activation posted, so only raw input is queued. */
    const focusOn = (/** @type {number} */ target)=>{
        fns.SetFocus.handler([target]);
        queue.purge(hwnd);
        queue.purge(other);
    };
    focusOn(hwnd);
    putDevices(memory, [[1, 6, 0, 0]]);
    assert.equal(fns.RegisterRawInputDevices.handler([DEVICES, 1, RAWINPUTDEVICE_SIZE]), 1);

    /** @returns {number[]} the window, wParam and the RAWKEYBOARD's fields */
    const next = ()=>{
        assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
        assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_INPUT);
        memory.putU32s(COUNT, [RAWINPUT_KEYBOARD_SIZE]);
        assert.equal(fns.GetRawInputData.handler([memory.u32(MSG_BUFFER + MSG.lParam),
            RID_INPUT, RAW, COUNT, RAWINPUTHEADER_SIZE]), RAWINPUT_KEYBOARD_SIZE);
        assert.equal(memory.u32(RAW), 1, 'RIM_TYPEKEYBOARD');
        return [memory.u32(MSG_BUFFER + MSG.hwnd), memory.u32(MSG_BUFFER + MSG.wParam),
            u16(memory, RAW + 16), u16(memory, RAW + 18), u16(memory, RAW + 22),
            memory.u32(RAW + 24)];
    };
    service.rawInput({ device: 'key', scan: 0x1e, vk: 0x41, down: true });
    assert.deepEqual(next(), [hwnd, RIM_INPUT, 0x1e, 0, 0x41, WM_KEYDOWN]);
    focusOn(other);
    service.rawInput({ device: 'key', scan: 0x1d, extended: true, vk: 0x11, down: false });
    assert.deepEqual(next(), [other, RIM_INPUT, 0x1d, RI_KEY_BREAK | RI_KEY_E0, 0x11, WM_KEYUP]);

    putDevices(memory, [[1, 6, 0, hwnd]]);
    fns.RegisterRawInputDevices.handler([DEVICES, 1, RAWINPUTDEVICE_SIZE]);
    service.rawInput({ device: 'key', scan: 0x1e, vk: 0x41, down: true });
    assert.equal(queue.depth(), 0, 'a window in the background is not told');
    putDevices(memory, [[1, 6, RIDEV_INPUTSINK, hwnd]]);
    fns.RegisterRawInputDevices.handler([DEVICES, 1, RAWINPUTDEVICE_SIZE]);
    service.rawInput({ device: 'key', scan: 0x1e, vk: 0x41, down: true });
    assert.deepEqual(next().slice(0, 2), [hwnd, RIM_INPUTSINK], 'unless it is a sink');
});

test('the service says the application is deactivated from WM_ACTIVATEAPP(0) until '
    + 'WM_ACTIVATEAPP(1)', ()=>{
    // What a layer outside this one asks when its own state follows the
    // application's activation: DirectDraw's exclusive mode is lost when the
    // application is told it is no longer the active one (ddraw's
    // test_coop_level_mode_set and test_lost_device), not when the program
    // activates another window of its own.
    const context = setup();
    const { fns, memory, service } = context;
    assert.equal(service.deactivated(), false, 'nothing has told it otherwise yet');
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const other = createWindow(fns, memory, { style: WS_VISIBLE });
    fns.SetForegroundWindow.handler([hwnd]);
    assert.equal(service.deactivated(), false);
    fns.SetForegroundWindow.handler([other]);
    assert.equal(service.deactivated(), false, 'another of its own windows keeps it active');

    fns.SetForegroundWindow.handler([fns.GetDesktopWindow.handler()]);
    assert.equal(service.deactivated(), true, 'the desktop took the activation');
    fns.SetForegroundWindow.handler([hwnd]);
    assert.equal(service.deactivated(), false, 'and it came back');
});

test('the service counts every time the application was deactivated', ()=>{
    // A layer that reads the state only when a program next calls it has to
    // learn of a deactivation that came and went in between: DirectDraw's
    // video memory is lost by one, and a program that stops drawing while it
    // is in the background calls nothing until it is back.
    const context = setup();
    const { fns, memory, service } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    fns.SetForegroundWindow.handler([hwnd]);
    assert.equal(service.deactivations(), 0);
    const desktop = fns.GetDesktopWindow.handler();
    fns.SetForegroundWindow.handler([desktop]);
    fns.SetForegroundWindow.handler([desktop]);
    assert.equal(service.deactivations(), 1, 'once for each time it went, not each call');
    fns.SetForegroundWindow.handler([hwnd]);
    assert.equal(service.deactivated(), false);
    assert.equal(service.deactivations(), 1, 'and the count stays once it is back');
    fns.SetForegroundWindow.handler([desktop]);
    fns.SetForegroundWindow.handler([hwnd]);
    assert.equal(service.deactivations(), 2);
});

test('SetWindowTextW hands an ANSI window its text in the ANSI page, lent for the call', ()=>{
    const context = setup({
        heap: true,
        reply: (/** @type {any} */ message)=>context.fns.DefWindowProcA.handler(
            [message.hwnd, message.message, message.wParam, message.lParam]),
    });
    const { fns, memory, released, dispatched } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    const WIDE = 0x10600;
    // e acute is in Windows-1252, a Cyrillic letter is not and becomes '?'.
    memory.writeMemory(WIDE, new Uint8Array(Buffer.from('Café Ж\0', 'utf16le')));
    released.length = 0;

    assert.equal(argBytesOf(fns.SetWindowTextW), 8);
    assert.equal(fns.SetWindowTextW.handler([hwnd, WIDE]), 1);
    const sent = dispatched.at(-1);
    assert.equal(sent.message, 0x000c, 'WM_SETTEXT reached the procedure');
    assert.deepEqual(released, [sent.lParam], 'the ANSI copy is given back after the message');
    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 64]), 6);
    assert.deepEqual([...memory.readMemory(TEXT_BUFFER, 7)], [0x43, 0x61, 0x66, 0xe9, 0x20,
        0x3f, 0]);
    assert.equal(fns.SetWindowTextW.handler([0x9999, WIDE]), 0, 'no such window');
});

test('text ending just short of the end of its memory is read without reading past it', async()=>{
    // Past the end lies another allocation, or nothing: memory refuses a read
    // that runs into it, as the memory layer refuses one past a region's end.
    const WM_SETTEXT = 0x000c;
    // The guest is over the test's bytes alone: a read past their end faults.
    /** @param {ReturnType<typeof fakeMemory>} memory */
    const ending = memory=>memory.bytes.length;

    // SetDlgItemTextW hands the control its text in the ANSI page.
    const context = setup({
        heap: true,
        reply: (/** @type {any} */ message)=>context.fns.DefWindowProcA.handler(
            [message.hwnd, message.message, message.wParam, message.lParam]),
    });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const dialog = createWindow(fns, memory);
    const control = createWindow(fns, memory, { style: WS_CHILD, parent: dialog, menu: 0x5aa });
    const end = ending(memory);
    putWide(memory, end - 8 - 12, 'Ready');
    assert.equal(fns.SetDlgItemTextW.handler([dialog, 0x5aa, end - 8 - 12]), 1);
    assert.equal(fns.GetWindowTextA.handler([control, TEXT_BUFFER, 64]), 5);
    assert.equal(memory.readCString(TEXT_BUFFER, 64), 'Ready');

    // A WM_SETTEXT for another program's window carries the text across.
    const directory = testDirectory();
    const first = setup({ directory, processId: 0x100,
        caller: { current: { name: 'main', id: 0x104 } } });
    const second = setup({ directory, processId: 0x200, heap: true,
        caller: { current: { name: 'other', id: 0x204 } } });
    for (const each of [first, second])
    {
        putClass(each.memory);
        each.fns.RegisterClassA.handler([CLASS_STRUCT]);
    }
    const theirs = createWindow(second.fns, second.memory);
    const away = ending(first.memory);
    first.memory.putString(away - 8 - 6, 'title');
    assert.equal(await first.fns.SendNotifyMessageA.handler([theirs, WM_SETTEXT, 0,
        away - 8 - 6]), 1);
    second.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    const delivered = second.dispatched.find(each=>each.message === WM_SETTEXT);
    assert.ok(delivered, 'the text reached the other program');
    assert.equal(second.memory.readCString(delivered.lParam, 16), 'title');
});

test('a queued cross-process message owns its text and data before the sender returns',
    async()=>{
        const directory = testDirectory();
        const sender = setup({ directory, processId: 0x100, memorySize: 0x40000,
            caller: { current: { name: 'main', id: 0x104 } } });
        const receiver = setup({ directory, processId: 0x200, heap: true, memorySize: 0x40000,
            caller: { current: { name: 'other', id: 0x204 } } });
        const { memory, fns, dispatched, released } = receiver;
        memory.bytes.fill(0xd5, HEAP_BASE);
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const target = createWindow(fns, memory);
        const first = 0x10ffd;
        sender.memory.guest.snapshot = ()=>assert.fail('there is no whole-message staging buffer');
        sender.memory.bytes.fill(65, first, first + 0x10010);
        assert.equal(await sender.fns.SendNotifyMessageA.handler(
            [target, WM_SETTEXT, 0, first]), 1);
        sender.memory.bytes.fill(0);
        fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
        const text = dispatched.find(each=>each.message === WM_SETTEXT);
        assert.ok(text);
        assert.equal(memory.bytes[text.lParam], 65);
        assert.equal(memory.bytes[text.lParam + 0xffff], 65);
        assert.equal(memory.bytes[text.lParam + 0x10000], 0, 'a clipped text is terminated');
        assert.ok(released.includes(text.lParam));
        sender.memory.bytes.set([1, 2, 3, 4, 5, 6], first);
        sender.memory.putU32s(CLASS_STRUCT, [0xabcdef01, 6, first]);
        const copydata = 0x004a;
        assert.equal(await sender.fns.SendNotifyMessageA.handler([target, copydata, 0,
            CLASS_STRUCT]), 1);
        sender.memory.bytes.fill(0);
        fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
        const data = dispatched.find(each=>each.message === copydata);
        assert.ok(data);
        assert.equal(memory.readU32(data.lParam), 0xabcdef01);
        assert.equal(memory.readU32(data.lParam + 4), 6);
        const at = memory.readU32(data.lParam + 8);
        assert.deepEqual([...memory.bytes.subarray(at, at + 6)], [1, 2, 3, 4, 5, 6]);
        assert.ok(released.includes(data.lParam));
        const before = released.length;
        memory.guest.setBytes = ()=>{ throw new Error('recipient memory failed'); };
        sender.memory.putString(first, 'retry');
        await assert.rejects(async()=>sender.fns.SendNotifyMessageA.handler(
            [target, WM_SETTEXT, 0, first]), /recipient memory failed/);
        assert.equal(released.length, before + 1);
    });

for (const [from, to] of /** @type {(4 | 8)[][]} */ ([[8, 8], [8, 4], [4, 8]]))
{
    test(`WM_COPYDATA from a ${from * 8}-bit program is laid out for a ${to * 8}-bit one`,
        async()=>{
            const directory = testDirectory();
            const sender = setup({ directory, processId: 0x100, pointerSize: from,
                caller: { current: { name: 'main', id: 0x104 } } });
            const { memory, fns, dispatched } = setup({ directory, processId: 0x200, heap: true,
                pointerSize: to, caller: { current: { name: 'other', id: 0x204 } } });
            memory.putString(CLASS_NAME, 'MainWnd');
            memory.putU32s(CLASS_STRUCT, to === 8 ? [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0,
                0x11, 0, 0x22, 0, 0x33, 0, 0, 0, CLASS_NAME, 0] : [0x0003, WNDPROC, 0, 0,
                HINSTANCE, 0x11, 0x22, 0x33, 0, CLASS_NAME]);
            assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
            const target = createWindow(fns, memory);
            const { guest } = sender.memory;
            guest.setBytes(0x10800, Uint8Array.of(1, 2, 3, 4, 5));
            // COPYDATASTRUCT: dwData, cbData, lpData, the pointers eight bytes at 64 bits.
            guest.setPtr(CLASS_STRUCT, 0x1234);
            guest.set32(CLASS_STRUCT + from, 5);
            guest.setPtr(CLASS_STRUCT + 2 * from, 0x10800);
            assert.equal(await sender.fns.SendNotifyMessageA.handler([target, 0x4a, 0,
                CLASS_STRUCT]), 1);
            fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
            const { lParam } = /** @type {any} */ (
                dispatched.find(each=>each.message === 0x4a));
            assert.deepEqual([memory.guest.ptr(lParam), memory.guest.u32(lParam + to)],
                [0x1234, 5]);
            const at = memory.guest.ptr(lParam + 2 * to);
            assert.deepEqual([...memory.bytes.subarray(at, at + 5)], [1, 2, 3, 4, 5]);
        });
}

test('a wide message crossing pages has a complete zero unit in the receiving process',
    async()=>{
        const directory = testDirectory();
        const sender = setup({ directory, processId: 0x100,
            caller: { current: { name: 'main', id: 0x104 } } });
        const receiver = setup({ directory, processId: 0x200, heap: true,
            caller: { current: { name: 'other', id: 0x204 } } });
        const { memory, fns, dispatched } = receiver;
        memory.bytes.fill(0xd5, HEAP_BASE);
        putClass(memory);
        putWide(memory, CLASS_NAME, 'WideWnd');
        fns.RegisterClassW.handler([CLASS_STRUCT]);
        const target = fns.CreateWindowExW.handler(
            [0, CLASS_NAME, 0, 0, 0, 0, 100, 100, 0, 0, HINSTANCE, 0]);
        const first = 0x10fff;
        putWide(sender.memory, first, '東京');
        sender.memory.guest.snapshot = ()=>assert.fail('wide input is transferred by frame');
        assert.equal(await sender.fns.SendNotifyMessageW.handler(
            [target, WM_SETTEXT, 0, first]), 1);
        sender.memory.bytes.fill(0);
        fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
        const text = dispatched.find(each=>each.message === WM_SETTEXT);
        assert.ok(text);
        assert.equal(readWide(memory, text.lParam), '東京');
        assert.deepEqual([...memory.bytes.subarray(text.lParam + 4, text.lParam + 6)], [0, 0]);
    });

test('SetWindowTextW fails where there is no heap to put the ANSI text in', ()=>{
    const { fns, memory, hwnd } = withWindow();
    memory.writeMemory(0x10600, new Uint8Array(Buffer.from('Title\0', 'utf16le')));
    assert.equal(fns.SetWindowTextW.handler([hwnd, 0x10600]), 0);
});

test('EnumWindows hands over every top-level window, topmost first, until told to stop',
    async()=>{
        const ENUMPROC = 0x405000;
        const { fns, memory, called } = setup({ hookReply: ()=>1 });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const first = createWindow(fns, memory);
        const child = createWindow(fns, memory, { parent: first, style: WS_CHILD });
        const second = createWindow(fns, memory);
        const third = createWindow(fns, memory);
        fns.SetForegroundWindow?.handler([first]);
        fns.SetWindowPos.handler([first, 0, 0, 0, 0, 0, 0x3]); // HWND_TOP, no move or size

        assert.equal(argBytesOf(fns.EnumWindows), 8);
        assert.equal(await fns.EnumWindows.handler([ENUMPROC, 0x77]), 1);
        const listed = called.filter(one=>one.entry === ENUMPROC).map(one=>one.args[0]);
        assert.deepEqual(listed, [first, third, second],
            'the one brought to the top, then the rest newest first, never a child');
        assert.ok(!listed.includes(child));
        assert.ok(called.every(one=>one.entry !== ENUMPROC
            || (one.args[1] === 0x77 && one.thread === THREAD)));

        const stopping = setup({ hookReply: ()=>0 });
        putClass(stopping.memory);
        stopping.fns.RegisterClassA.handler([CLASS_STRUCT]);
        createWindow(stopping.fns, stopping.memory);
        createWindow(stopping.fns, stopping.memory);
        assert.equal(await stopping.fns.EnumWindows.handler([ENUMPROC, 0]), 0,
            'FALSE from the callback is the answer too');
        assert.equal(stopping.called.filter(one=>one.entry === ENUMPROC).length, 1);

        assert.equal(stopping.fns.EnumWindows.handler([0, 0]), 0);
        assert.equal(stopping.errors.at(-1), 87, 'ERROR_INVALID_PARAMETER for no callback');
    });

test('DrawText with a count draws that many characters of a buffer with no terminator', ()=>{
    // A program drawing part of a buffer passes the part's length, and what
    // follows it is more text, not a terminator.
    const { memory, fns } = setup();
    for (let at = 0; at < 80; at++)
    {
        memory.bytes[TEXT_BUFFER + at] = 'HelloWorld'.charCodeAt(at % 10);
    }
    memory.putU32s(RECT_BUFFER, [0, 0, 0, 0]);
    const DT_CALCRECT = 0x400;
    assert.ok(fns.DrawTextA.handler([0, TEXT_BUFFER, 5, RECT_BUFFER, DT_CALCRECT]) > 0);
    const [left, , right] = [0, 4, 8].map(at=>memory.u32(RECT_BUFFER + at) | 0);
    assert.equal(right - left, 5 * 8, 'five cells, not the eighty that follow');
});

test('DrawTextW measures UTF-16 text, terminated or counted in characters', ()=>{
    const { memory, fns } = setup();
    const DT_CALCRECT = 0x400;
    memory.writeMemory(TEXT_BUFFER, new Uint8Array(Buffer.from('Steam\0more', 'utf16le')));
    const width = (/** @type {number} */ count)=>{
        memory.putU32s(RECT_BUFFER, [0, 0, 0, 0]);
        assert.ok(fns.DrawTextW.handler([0, TEXT_BUFFER, count, RECT_BUFFER, DT_CALCRECT]) > 0);
        return (memory.u32(RECT_BUFFER + 8) | 0) - (memory.u32(RECT_BUFFER) | 0);
    };
    assert.equal(width(-1), 5 * 8, 'up to the terminator');
    assert.equal(width(3), 3 * 8, 'three characters, not three bytes');
    assert.equal(fns.DrawTextExW.handler([0, TEXT_BUFFER, 2, RECT_BUFFER, DT_CALCRECT, 0]), 16);
    assert.equal(argBytesOf(fns.DrawTextW), 20);
    assert.equal(argBytesOf(fns.DrawTextExW), 24);
});

// --- wide windows ---

/** @param {ReturnType<typeof fakeMemory>} memory @param {number} address @param {string} text */
function putWide(memory, address, text){
    memory.writeMemory(address, new Uint8Array(Buffer.from(`${text}\0`, 'utf16le')));
    return address;
}

/** @param {ReturnType<typeof fakeMemory>} memory @param {number} address */
function readWide(memory, address){
    let text = '';
    for (let at = address; ; at += 2)
    {
        const code = memory.bytes[at] | memory.bytes[at + 1] << 8;
        if (code === 0)
        {
            return text;
        }
        text += String.fromCharCode(code);
    }
}

const WIDE_CLASS = 0x10700;
const WIDE_TITLE = 0x10780;
const WM_SETTEXT = 0x000c;
const WM_GETTEXT = 0x000d;

test('a class registered wide makes wide windows, whose CREATESTRUCT names are wide', ()=>{
    /** @type {{ message: number, name: string, cls: string }[]} */
    const created = [];
    const context = setup({
        heap: true,
        reply: (/** @type {any} */ message)=>{
            if (message.message === WM_NCCREATE || message.message === WM_CREATE)
            {
                const { memory } = context;
                created.push({ message: message.message,
                    name: readWide(memory, memory.u32(message.lParam + 36)),
                    cls: readWide(memory, memory.u32(message.lParam + 40)) });
            }
            return message.message === WM_NCCREATE ? 1 : 0;
        },
    });
    const { fns, memory } = context;
    putClass(memory);
    putWide(memory, WIDE_CLASS, 'WideWnd');
    memory.putU32s(CLASS_STRUCT + WNDCLASSA.lpszClassName, [WIDE_CLASS]);
    assert.equal(argBytesOf(fns.RegisterClassW), 4);
    assert.ok(fns.RegisterClassW.handler([CLASS_STRUCT]) >= 0xc000);
    putWide(memory, WIDE_TITLE, 'Titre é');

    assert.equal(argBytesOf(fns.CreateWindowExW), 48);
    const hwnd = fns.CreateWindowExW.handler(
        [0, WIDE_CLASS, WIDE_TITLE, 0, 0, 0, 100, 100, 0, 0, HINSTANCE, 0]);
    assert.ok(hwnd);
    assert.equal(fns.IsWindowUnicode.handler([hwnd]), 1);
    assert.deepEqual(created, [
        { message: WM_NCCREATE, name: 'Titre é', cls: 'WideWnd' },
        { message: WM_CREATE, name: 'Titre é', cls: 'WideWnd' },
    ]);
    // The text the window manager keeps: this procedure answers WM_GETTEXT,
    // and GetWindowTextW with it, with nothing.
    assert.equal(fns.InternalGetWindowText.handler([hwnd, TEXT_BUFFER, 64]), 7);
    assert.equal(readWide(memory, TEXT_BUFFER), 'Titre é');
    assert.equal(fns.GetWindowTextW.handler([hwnd, TEXT_BUFFER, 64]), 0);
    assert.equal(readWide(memory, TEXT_BUFFER), '', 'the buffer emptied first');
    assert.equal(fns.FindWindowW.handler([WIDE_CLASS, 0]), hwnd);
    assert.equal(fns.GetClassNameW.handler([hwnd, TEXT_BUFFER, 4]), 3);
    assert.equal(readWide(memory, TEXT_BUFFER), 'Wid');
});

test('an ANSI class created through CreateWindowExW hears its CREATESTRUCT in ANSI', ()=>{
    /** @type {string[]} */
    const names = [];
    const context = setup({
        heap: true,
        reply: (/** @type {any} */ message)=>{
            if (message.message === WM_CREATE)
            {
                names.push(context.memory.readCString(context.memory.u32(message.lParam + 36), 64));
            }
            return message.message === WM_NCCREATE ? 1 : 0;
        },
    });
    const { fns, memory, released } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    putWide(memory, WIDE_CLASS, 'mainwnd');
    putWide(memory, WIDE_TITLE, 'Café');
    const hwnd = fns.CreateWindowExW.handler(
        [0, WIDE_CLASS, WIDE_TITLE, 0, 0, 0, 100, 100, 0, 0, HINSTANCE, 0]);
    assert.equal(fns.IsWindowUnicode.handler([hwnd]), 0);
    assert.deepEqual(names, ['Café']);
    // Two copies lent for the two messages, and the structure behind them.
    assert.ok(released.length >= 2);
});

test('SendMessageW and DefWindowProcW carry text wide to an ANSI window and back', ()=>{
    const context = setup({
        heap: true,
        reply: (/** @type {any} */ message)=>context.fns.DefWindowProcA.handler(
            [message.hwnd, message.message, message.wParam, message.lParam]),
    });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    putWide(memory, WIDE_TITLE, 'Neu €');

    assert.equal(argBytesOf(fns.SendMessageW), 16);
    assert.equal(fns.SendMessageW.handler([hwnd, WM_SETTEXT, 0, WIDE_TITLE]), 1);
    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 64]), 5);
    assert.equal(memory.bytes[TEXT_BUFFER + 4], 0x80, 'the euro sign in the ANSI page');

    assert.equal(fns.SendMessageW.handler([hwnd, WM_GETTEXT, 4, TEXT_BUFFER]), 3);
    assert.equal(readWide(memory, TEXT_BUFFER), 'Neu');
    assert.equal(fns.DefWindowProcW.handler([hwnd, WM_GETTEXT, 64, TEXT_BUFFER]), 5);
    assert.equal(readWide(memory, TEXT_BUFFER), 'Neu €');
});

test('a posted character reaches each retrieving call as its own code for it', ()=>{
    const { fns, memory, hwnd } = withWindow();
    fns.PostMessageA.handler([hwnd, WM_CHAR, 0x80, 1]);
    fns.PostMessageW.handler([hwnd, WM_CHAR, 0x20ac, 1]);
    assert.equal(fns.GetMessageW.handler([MSG_BUFFER, 0, 0, 0]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 0x20ac, 'the byte, as a wide character');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 0x80, 'the wide character, as the byte');
});

test('DispatchMessageW hands an ANSI procedure the page\'s byte for a character', ()=>{
    const { fns, memory, hwnd, dispatched } = withWindow();
    memory.putU32s(MSG_BUFFER, [hwnd, WM_CHAR, 0x20ac, 1, 0, 0, 0]);
    fns.DispatchMessageW.handler([MSG_BUFFER]);
    assert.equal(dispatched.at(-1).message, WM_CHAR);
    assert.equal(dispatched.at(-1).wParam, 0x80);
});

test('a procedure set through SetWindowLongW reads wide text, one set through A bytes', ()=>{
    const { fns, hwnd } = withWindow();
    assert.equal(fns.IsWindowUnicode.handler([hwnd]), 0);
    fns.SetWindowLongW.handler([hwnd, GWL_WNDPROC, 0x402000]);
    assert.equal(fns.IsWindowUnicode.handler([hwnd]), 1);
    assert.equal(fns.GetWindowLongW.handler([hwnd, GWL_WNDPROC]), 0x402000);
    fns.SetWindowLongA.handler([hwnd, GWL_WNDPROC, WNDPROC]);
    assert.equal(fns.IsWindowUnicode.handler([hwnd]), 0);
});

test('GetWindowLongPtrW and GetClassLongPtrW read a procedure as the wide calls do', ()=>{
    // A 64-bit SDL keeps the procedure GetWindowLongPtrW answers and calls
    // it through CallWindowProcW for every message its own one does not
    // take. Read as the ANSI side reads it, its own wide procedure came back
    // as a handle, which it took for another's, subclassed over, and called
    // itself through without end.
    const GWLP_WNDPROC = -4;
    const GCLP_WNDPROC = -24;
    const context = setup({ pointerSize: 8 });
    const { memory } = context;
    const fns = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        /** @type {unknown} */ (context.fns));
    // WNDCLASSA at 64 bits: the style, then every pointer and handle eight bytes.
    memory.putString(CLASS_NAME, 'MainWnd');
    memory.putU32s(CLASS_STRUCT, [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0x11, 0, 0x22, 0,
        0x33, 0, 0, 0, CLASS_NAME, 0]);
    assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
    const hwnd = createWindow(fns, memory);
    assert.notEqual(hwnd, 0);
    assert.equal(fns.GetWindowLongPtrA.handler([hwnd, GWLP_WNDPROC]), BigInt(WNDPROC));
    assert.equal(Number(fns.GetWindowLongPtrW.handler([hwnd, GWLP_WNDPROC]) & 0xffff0000n),
        0xffff0000, 'an ANSI procedure, read wide: a handle, as GetWindowLongW answers');
    fns.SetWindowLongPtrW.handler([hwnd, GWLP_WNDPROC, 0x402000]);
    assert.equal(fns.GetWindowLongPtrW.handler([hwnd, GWLP_WNDPROC]), 0x402000n,
        'set wide, read wide: its address');
    assert.equal(fns.GetWindowLongW.handler([hwnd, GWLP_WNDPROC]), 0, 'by the Ptr call alone');

    fns.SetClassLongPtrW.handler([hwnd, GCLP_WNDPROC, 0x403000]);
    assert.equal(fns.GetClassLongPtrW.handler([hwnd, GCLP_WNDPROC]), 0x403000n);
    assert.equal(fns.GetClassLongW.handler([hwnd, GCLP_WNDPROC]), 0x403000);
});

for (const pointerSize of /** @type {(4 | 8)[]} */ ([4, 8]))
{
    test(`a window long is reached by the calls of its size, ${pointerSize * 8}-bit`, ()=>{
        const context = setup({ pointerSize });
        const { memory, errors } = context;
        const fns = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
            /** @type {unknown} */ (context.fns));
        memory.putString(CLASS_NAME, 'MainWnd');
        memory.putU32s(CLASS_STRUCT, pointerSize === 4
            ? [0x0003, WNDPROC, 0, 0, HINSTANCE, 0x11, 0x22, 0x33, 0, CLASS_NAME]
            : [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0x11, 0, 0x22, 0, 0x33, 0, 0, 0,
                CLASS_NAME, 0]);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const hwnd = createWindow(fns, memory);
        const [PROCEDURE, INSTANCE, PARENT, ID, USERDATA] = [-4, -6, -8, -12, -21];
        /** What a call answers, or the last error where it set one. */
        const asked = (/** @type {string} */ call, /** @type {number[]} */ ...args)=>{
            errors.length = 0;
            const answer = fns[call].handler([hwnd, ...args]);
            return errors.length > 0 ? `error ${errors.at(-1)}` : answer;
        };
        const REFUSED = 'error 1413';
        const wide = pointerSize === 8;
        assert.equal(asked('GetWindowLongA', PROCEDURE), wide ? REFUSED : WNDPROC);
        assert.equal(asked('GetWindowLongA', INSTANCE), wide ? REFUSED : HINSTANCE);
        assert.equal(asked('GetWindowLongA', PARENT), wide ? REFUSED : 0);
        if (wide)
        {
            assert.equal(asked('SetWindowLongA', PROCEDURE, 0xdeadbeef), REFUSED);
            assert.equal(asked('GetWindowLongPtrA', PROCEDURE), BigInt(WNDPROC), 'as it was');
            assert.equal(asked('GetWindowLongPtrA', 0x1000), REFUSED);
        }
        assert.equal(asked('GetWindowLongA', 0x1000), REFUSED, 'past the class\'s own bytes');
        assert.equal(asked('SetWindowLongA', USERDATA, 0x1007b), 0);
        assert.equal(asked('GetWindowWord', USERDATA), 0x7b);
        assert.equal(asked('SetWindowWord', USERDATA, 0x7c), 0x7b);
        assert.equal(asked('GetWindowLongA', USERDATA), 0x1007c);
        for (const index of [PROCEDURE, INSTANCE, PARENT, ID])
        {
            assert.equal(asked('GetWindowWord', index), REFUSED);
            assert.equal(asked('SetWindowWord', index, 1), REFUSED);
        }
    });
}

test('a 64-bit window\'s GWLP_ longs: an address zero-extended, USERDATA and ID whole', ()=>{
    // A program linked /LARGEADDRESSAWARE keeps addresses past 2 GiB in a window: its procedure
    // and its module, read back as themselves, not as 0xFFFFFFFF_9...; and GWLP_USERDATA, where a
    // framework keeps its object, and GWLP_ID are LONG_PTRs kept whole by SetWindowLongPtr. One
    // set through SetWindowLong is a LONG, read back sign-extended (Wine's set_window_long).
    const GWLP_WNDPROC = -4;
    const GWLP_HINSTANCE = -6;
    const GWLP_ID = -12;
    const GWLP_USERDATA = -21;
    const context = setup({ pointerSize: 8 });
    const { memory } = context;
    const fns = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        /** @type {unknown} */ (context.fns));
    memory.putString(CLASS_NAME, 'MainWnd');
    memory.putU32s(CLASS_STRUCT, [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0x11, 0, 0x22, 0,
        0x33, 0, 0, 0, CLASS_NAME, 0]);
    assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
    const hwnd = createWindow(fns, memory);
    const high = 0x9000_2000;
    fns.SetWindowLongPtrA.handler([hwnd, GWLP_WNDPROC, high]);
    assert.equal(fns.GetWindowLongPtrA.handler([hwnd, GWLP_WNDPROC]), BigInt(high));
    fns.SetWindowLongPtrA.handler([hwnd, GWLP_HINSTANCE, high]);
    assert.equal(fns.GetWindowLongPtrA.handler([hwnd, GWLP_HINSTANCE]), BigInt(high));
    for (const index of [GWLP_USERDATA, GWLP_ID])
    {
        assert.equal(fns.SetWindowLongPtrA.handler([hwnd, index, 0x0123456789abcdefn]), 0n);
        assert.equal(fns.GetWindowLongPtrA.handler([hwnd, index]), 0x0123456789abcdefn,
            'all eight bytes');
        assert.equal(fns.SetWindowLongPtrA.handler([hwnd, index, high]),
            0x0123456789abcdefn, 'answers the long it replaced, whole');
        assert.equal(fns.GetWindowLongPtrA.handler([hwnd, index]), BigInt(high),
            'an address past 2 GiB is itself');
        fns.SetWindowLongA.handler([hwnd, index, -2]);
        assert.equal(fns.GetWindowLongPtrA.handler([hwnd, index]), 0xfffffffffffffffen,
            'a LONG set through SetWindowLong, sign-extended');
    }
});

test('a class is unregistered by its wide name, and not while a window of it is left', ()=>{
    const { fns, memory, hwnd } = withWindow();
    putWide(memory, WIDE_CLASS, 'MainWnd');
    assert.equal(fns.UnregisterClassW.handler([WIDE_CLASS, HINSTANCE]), 0);
    fns.DestroyWindow.handler([hwnd]);
    assert.equal(fns.UnregisterClassW.handler([WIDE_CLASS, HINSTANCE]), 1);
    assert.equal(fns.GetClassInfoW.handler([HINSTANCE, WIDE_CLASS, 0x10800]), 0);
});

test('GetClassInfoW reports the class by the wide name it was asked by', ()=>{
    const { fns, memory } = withWindow();
    putWide(memory, WIDE_CLASS, 'MAINWND');
    assert.notEqual(fns.GetClassInfoW.handler([HINSTANCE, WIDE_CLASS, 0x10800]), 0);
    // Registered through the ANSI form, its procedure reads ANSI: the wide
    // call answers its handle, the ANSI one its address.
    assert.equal(memory.u32(0x10800 + WNDCLASSA.lpfnWndProc) >>> 16, 0xffff);
    assert.equal(memory.u32(0x10800 + WNDCLASSA.lpszClassName), WIDE_CLASS);
    assert.notEqual(fns.GetClassInfoA.handler([HINSTANCE, CLASS_NAME, 0x10800]), 0);
    assert.equal(memory.u32(0x10800 + WNDCLASSA.lpfnWndProc), WNDPROC);
});

test('GetMessage on a window already destroyed fails at once rather than waiting for ever', ()=>{
    const { fns, hwnd, errors } = withWindow();
    fns.DestroyWindow.handler([hwnd]);
    assert.equal(fns.GetMessageA.handler([MSG_BUFFER, hwnd, 0, 0]), -1);
    assert.equal(fns.GetMessageW.handler([MSG_BUFFER, hwnd, 0, 0]), -1);
    assert.equal(errors.at(-1), 1400, 'ERROR_INVALID_WINDOW_HANDLE');
});

test('LockWindowUpdate locks one window at a time, and a null window unlocks it', ()=>{
    const { fns, memory, hwnd } = withWindow();
    const other = createWindow(fns, memory, { style: 0, x: 0, y: 0, width: 50, height: 40 });
    assert.equal(fns.LockWindowUpdate.handler([hwnd]), 1);
    assert.equal(fns.LockWindowUpdate.handler([other]), 0, 'a second while one is locked');
    assert.equal(fns.LockWindowUpdate.handler([hwnd]), 0, 'nor the same one again');
    assert.equal(fns.LockWindowUpdate.handler([0]), 1, 'unlocked');
    assert.equal(fns.LockWindowUpdate.handler([other]), 1, 'and another can be locked then');
    assert.equal(fns.LockWindowUpdate.handler([0]), 1);
    assert.equal(fns.LockWindowUpdate.handler([0x12345]), 0, 'no window, no lock');
});

test('a window CreateWindowEx makes visible is hidden while it is made -- to its CBT hook, '
    + 'WM_NCCREATE and WM_CREATE -- and shown once the call returns', async()=>{
    /** @type {any} */
    let calls = null;
    /** @type {string[]} */
    const seen = [];
    /** @param {string} who @param {number} hwnd */
    const look = (who, hwnd)=>seen.push(`${who}:${calls.IsWindowVisible.handler([hwnd])}`);
    const context = setup({
        heap: true,
        reply: message=>{
            if (message.message === 0x0081 || message.message === 0x0001)
            {
                look(`0x${message.message.toString(16)}`, message.hwnd);
            }
            return message.message === 0x0081 ? 1 : 0;
        },
        hookReply: (entry, args)=>{
            if (args[0] === HCBT_CREATEWND)
            {
                look('hook', args[1]);
            }
            return 0;
        },
    });
    calls = context.fns;
    calls.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 0]);
    putClass(context.memory);
    calls.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = await createWindow(calls, context.memory, { style: WS_VISIBLE | 0x80000000 });
    assert.deepEqual(seen, ['hook:0', '0x81:0', '0x1:0']);
    assert.equal(calls.IsWindowVisible.handler([hwnd]), 1);
    assert.notEqual(calls.GetWindowLongA.handler([hwnd, GWL_STYLE]) & WS_VISIBLE, 0);
});

test('InternalGetWindowIcon hands out a copy of the class\'s icon, the small one for '
    + 'ICON_SMALL', async()=>{
    const { fns, memory } = setup();
    const big = fns.CreateIcon.handler([0, 40, 40, 1, 32, 0, 0]);
    const small = fns.CreateIcon.handler([0, 16, 16, 1, 32, 0, 0]);
    memory.putString(CLASS_NAME, 'IconWindowClass');
    memory.putU32s(CLASS_STRUCT, [48, 0, WNDPROC, 0, 0, HINSTANCE, big, 0, 0, 0, CLASS_NAME,
        small]);
    fns.RegisterClassExA.handler([CLASS_STRUCT]);
    const hwnd = await createWindow(fns, memory);
    const bigCopy = fns.InternalGetWindowIcon.handler([hwnd, 1]);
    const smallCopy = fns.InternalGetWindowIcon.handler([hwnd, 0]);
    assert.notEqual(bigCopy, big, 'a copy, the caller\'s to destroy');
    assert.notEqual(smallCopy, small);
    fns.GetIconInfo.handler([bigCopy, RECT_BUFFER]);
    assert.deepEqual([memory.u32(RECT_BUFFER + 4), memory.u32(RECT_BUFFER + 8)], [20, 20],
        'the big one');
    fns.GetIconInfo.handler([smallCopy, RECT_BUFFER]);
    assert.deepEqual([memory.u32(RECT_BUFFER + 4), memory.u32(RECT_BUFFER + 8)], [8, 8],
        'the small one');
    assert.equal(fns.DestroyIcon.handler([bigCopy]), 1);
    assert.equal(fns.InternalGetWindowIcon.handler([0x9999, 1]), 0, 'no window, no icon');
});

test('EnumThreadWindows hands the callback the thread\'s top-level windows until it answers '
    + 'FALSE, and answers TRUE when it never does', async()=>{
    /** @type {number[]} */
    const handed = [];
    let stopAt = 0;
    const context = setup({ hookReply: (entry, args)=>{
        handed.push(args[0]);
        return handed.length === stopAt ? 0 : 1;
    } });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const ENUM_PROC = 0x405000;
    assert.equal(await fns.EnumThreadWindows.handler([1, ENUM_PROC, 0]), 1, 'none is TRUE');
    const first = await createWindow(fns, memory);
    const second = await createWindow(fns, memory);
    await createWindow(fns, memory, { style: WS_CHILD, parent: first });
    assert.equal(await fns.EnumThreadWindows.handler([1, ENUM_PROC, 0]), 1);
    assert.deepEqual(handed, [second, first], 'topmost first, no child');
    assert.equal(await fns.EnumThreadWindows.handler([2, ENUM_PROC, 0]), 1, 'another thread\'s');
    handed.length = 0;
    stopAt = 1;
    assert.equal(await fns.EnumThreadWindows.handler([1, ENUM_PROC, 0]), 0, 'stopped by FALSE');
    assert.deepEqual(handed, [second]);
});

test('GetWindowText with no buffer answers nothing, and a top-level window with a menu handle '
    + 'that names no menu is not made', async()=>{
    const { fns, memory, errors } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = await createWindow(fns, memory);
    assert.equal(fns.GetWindowTextA.handler([hwnd, 0, 1024]), 0);
    assert.equal(fns.GetWindowTextW.handler([hwnd, 0, 1024]), 0);
    assert.equal(await createWindow(fns, memory, { menu: 1 }), 0);
    assert.equal(errors.at(-1), 1401, 'ERROR_INVALID_MENU_HANDLE');
    const menu = fns.CreateMenu.handler();
    assert.notEqual(await createWindow(fns, memory, { menu }), 0, 'a real menu is taken');
    assert.notEqual(await createWindow(fns, memory, { style: WS_CHILD, parent: hwnd, menu: 1 }), 0,
        'a child\'s hMenu is its id');
});

test('a child window that leaves its size to the system is given none, a top-level one the '
    + 'default', async()=>{
    const { fns, memory } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const parent = await createWindow(fns, memory);
    const child = await createWindow(fns, memory, { style: WS_CHILD, parent, x: CW_USEDEFAULT,
        y: CW_USEDEFAULT, width: CW_USEDEFAULT, height: CW_USEDEFAULT });
    /** @param {number} hwnd */
    const sizeOf = hwnd=>{
        fns.GetWindowRect.handler([hwnd, RECT_BUFFER]);
        return [memory.u32(RECT_BUFFER + 8) - memory.u32(RECT_BUFFER),
            memory.u32(RECT_BUFFER + 12) - memory.u32(RECT_BUFFER + 4)];
    };
    assert.deepEqual(sizeOf(child), [0, 0]);
    const top = await createWindow(fns, memory, { x: CW_USEDEFAULT, y: CW_USEDEFAULT,
        width: CW_USEDEFAULT, height: CW_USEDEFAULT });
    assert.deepEqual(sizeOf(top), [640, 480]);
    assert.equal(await fns.CreateWindowExA.handler([0x40, CLASS_NAME, TITLE, WS_CHILD, 0, 0,
        10, 10, parent, 0, HINSTANCE, 0]), 0, 'WS_EX_MDICHILD outside an MDI client makes none');
});

test('an MDI frame keeps its documents in an MDIClient: made, activated in turn, destroyed, '
    + 'chosen from the Window menu', async()=>{
    const WM_MDICREATE = 0x0220;
    const WM_MDIDESTROY = 0x0221;
    const WM_MDIACTIVATE = 0x0222;
    const WM_MDIGETACTIVE = 0x0229;
    const WM_COMMAND = 0x0111;
    const CLIENT_CLASS = 0x10400;
    const CLIENT_CREATE = 0x10500;
    const CHILD_CREATE = 0x10600;
    // The bridge's rule: a program's procedure answers later, and past that
    // answer the processor is another thread's -- callerThread names that
    // one, and a call into the guest that names no thread cannot be made.
    const OTHER = { name: 'other' };
    const caller = { current: THREAD };
    /** @type {string[]} */
    const wrong = [];
    /** What the client answers WM_MDIGETACTIVE with while a child is told it is going. */
    /** @type {[number, number][]} */
    const going = [];
    const clientOf = { hwnd: 0 };
    // With a heap, which the CREATESTRUCT a window's WM_CREATE carries is put in.
    const { fns: table, memory, dispatched } = setup({ heap: true, caller,
        reply: (message, thread)=>{
            if (message.message === WM_MDIACTIVATE && message.hwnd === message.wParam)
            {
                going.push([message.wParam, /** @type {number} */ (table.SendMessageA
                    .handler([clientOf.hwnd, WM_MDIGETACTIVE, 0, 0]))]);
            }
            const runOn = thread ?? (caller.current === THREAD ? THREAD : null);
            if (!runOn)
            {
                throw new Error('a guest callback made after an await must name the thread');
            }
            if (runOn !== THREAD)
            {
                wrong.push(`0x${message.message.toString(16)} ran on ${runOn.name}`);
            }
            return Promise.resolve().then(()=>{
                caller.current = OTHER;
                return message.message === 0x0081 ? 1 : 0;
            });
        } });
    // Each call the program makes holds the processor until its first await.
    const fns = new Proxy(/** @type {any} */ (table), { get: (target, name)=>({
        handler: (/** @type {number[]} */ args)=>{
            caller.current = THREAD;
            return target[name].handler(args);
        },
    }) });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const frame = await createWindow(fns, memory);
    memory.putString(CLIENT_CLASS, 'mdiclient');
    // CLIENTCREATESTRUCT: no Window menu, children numbered from 0xff00.
    memory.putU32s(CLIENT_CREATE, [0, 0xff00]);
    const client = await fns.CreateWindowExA.handler([0x200, CLIENT_CLASS, 0,
        WS_CHILD | WS_VISIBLE | 0x06000000, 0, 0, 200, 160, frame, 0xe900, HINSTANCE,
        CLIENT_CREATE]);
    assert.notEqual(client, 0, 'the MDIClient class exists');
    clientOf.hwnd = client;
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), 0);

    // MDICREATESTRUCTA: the frame's own class, its title, the instance, a cascaded place.
    const makeChild = ()=>{
        memory.putU32s(CHILD_CREATE, [CLASS_NAME, TITLE, HINSTANCE, CW_USEDEFAULT, CW_USEDEFAULT,
            CW_USEDEFAULT, CW_USEDEFAULT, 0, 0x1234]);
        return /** @type {Promise<number>} */ (fns.SendMessageA.handler([client, WM_MDICREATE,
            0, CHILD_CREATE]));
    };
    const first = await makeChild();
    assert.notEqual(first, 0);
    assert.equal(fns.GetParent.handler([first]), client, 'a child of the client');
    assert.equal(fns.GetDlgCtrlID.handler([first]), 0xff00, 'numbered from the first id');
    assert.equal(fns.IsWindowVisible.handler([first]), 1);
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), first);
    // WM_CREATE: an MDICREATESTRUCT of what was asked, CW_USEDEFAULT and the
    // creator's lParam kept, in a CREATESTRUCT of what the client made of it.
    const create = dispatched.find(m=>m.hwnd === first && m.message === 0x0001);
    const asked = memory.u32(create.lParam);
    assert.deepEqual([0, 4, 8, 12, 16, 20, 24, 28, 32].map(at=>memory.u32(asked + at)),
        [CLASS_NAME, TITLE, HINSTANCE, CW_USEDEFAULT, CW_USEDEFAULT, CW_USEDEFAULT, CW_USEDEFAULT,
            0, 0x1234], 'the MDICREATESTRUCT asked for');
    assert.equal(memory.u32(create.lParam + 32), (WS_CHILD | WS_VISIBLE | 0x04000000
        | 0x00c00000 | 0x00080000 | 0x00040000 | 0x00020000 | 0x00010000) >>> 0,
    'a visible captioned child with a frame, a system menu and both boxes');
    assert.equal(memory.u32(create.lParam + 44) & 0x40, 0x40, 'WS_EX_MDICHILD');
    assert.notEqual(memory.u32(create.lParam + 28), CW_USEDEFAULT, 'a place given');
    assert.ok(memory.u32(create.lParam + 20) > 0 && memory.u32(create.lParam + 20) < 0x10000,
        'and a size');
    assert.ok(dispatched.some(m=>m.hwnd === first && m.message === WM_MDIACTIVATE
        && m.wParam === 0 && m.lParam === first), 'told it is activated');

    const second = await makeChild();
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), second);
    assert.ok(dispatched.some(m=>m.hwnd === first && m.message === WM_MDIACTIVATE
        && m.wParam === first && m.lParam === second), 'the first told it is deactivated');
    assert.equal(fns.GetDlgCtrlID.handler([second]), 0xff01);

    // The Window menu's command for the first activates it, through DefFrameProc.
    assert.equal(await fns.DefFrameProcA.handler([frame, client, WM_COMMAND, 0xff00, 0]), 0);
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), first);

    // Closing the active child is its client's WM_MDIDESTROY; the other goes active.
    assert.equal(await fns.DefMDIChildProcA.handler([first, WM_CLOSE, 0, 0]), 0);
    assert.equal(fns.IsWindow.handler([first]), 0, 'destroyed');
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), second);
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIDESTROY, second, 0]), 0);
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), 0);

    // CreateMDIWindow and CreateWindowEx with WS_EX_MDICHILD make the same child.
    const third = await fns.CreateMDIWindowA.handler([CLASS_NAME, TITLE, 0, CW_USEDEFAULT,
        CW_USEDEFAULT, CW_USEDEFAULT, CW_USEDEFAULT, client, HINSTANCE, 0x5678]);
    assert.equal(fns.GetParent.handler([third]), client);
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), third);
    const madeThird = dispatched.find(m=>m.hwnd === third && m.message === 0x0001);
    assert.equal(memory.u32(memory.u32(madeThird.lParam) + 32), 0x5678, 'its lParam');
    const fourth = await fns.CreateWindowExA.handler([0x40, CLASS_NAME, TITLE, 0,
        CW_USEDEFAULT, CW_USEDEFAULT, CW_USEDEFAULT, CW_USEDEFAULT, client, 0, HINSTANCE, 0x9abc]);
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), fourth,
        'a child made by CreateWindowEx is the client\'s too');
    assert.notEqual(fns.GetDlgCtrlID.handler([fourth]), fns.GetDlgCtrlID.handler([third]));
    assert.ok(going.length >= 3, `${going.length} deactivations`);
    assert.deepEqual(going.filter(([told, active])=>told !== active), [],
        'a child told it is going is still the active one while it is told');
    assert.deepEqual(wrong, [], 'every procedure ran on the thread whose call it answered');
});

test('under MDIS_ALLCHILDSTYLES an MDI child has the style it asks for, and one not shown is '
    + 'not made active', async()=>{
    const WM_MDIGETACTIVE = 0x0229;
    const WS_POPUP = 0x80000000;
    const CLIENT_CLASS = 0x10400;
    const CLIENT_CREATE = 0x10500;
    const { fns, memory, dispatched } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const frame = await createWindow(fns, memory);
    memory.putString(CLIENT_CLASS, 'mdiclient');
    memory.putU32s(CLIENT_CREATE, [0, 0x100]);
    const client = await fns.CreateWindowExA.handler([0, CLIENT_CLASS, 0,
        WS_CHILD | WS_VISIBLE | 0x1, 0, 0, 200, 160, frame, 1, HINSTANCE, CLIENT_CREATE]);
    const hidden = await fns.CreateMDIWindowA.handler([CLASS_NAME, TITLE, 0, 0, 0, 50, 40,
        client, HINSTANCE, 0]);
    const made = dispatched.find(m=>m.hwnd === hidden && m.message === 0x0001);
    assert.equal(memory.u32(made.lParam + 32), (WS_CHILD | 0x04000000) >>> 0,
        'WS_CHILD and WS_CLIPSIBLINGS and nothing else');
    assert.equal(fns.GetDlgCtrlID.handler([hidden]), 0x100);
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), 0);
    assert.equal(await fns.CreateMDIWindowA.handler([CLASS_NAME, TITLE, WS_VISIBLE | WS_POPUP,
        0, 0, 50, 40, client, HINSTANCE, 0]), 0, 'a popup under MDIS_ALLCHILDSTYLES is refused');
    const shown = await fns.CreateMDIWindowA.handler([CLASS_NAME, TITLE, WS_VISIBLE,
        0, 0, 50, 40, client, HINSTANCE, 0]);
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), shown);
    const disabled = await fns.CreateMDIWindowA.handler([CLASS_NAME, TITLE,
        WS_VISIBLE | 0x08000000, 0, 0, 50, 40, client, HINSTANCE, 0]);
    assert.notEqual(disabled, 0);
    assert.equal(await fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]), shown,
        'a disabled child is never activated');
});

test('DefMDIChildProc answers WM_GETMINMAXINFO with the client filled and the frame beyond it',
    async()=>{
        // MSDN DefMDIChildProc: WM_GETMINMAXINFO "calculates the size of a
        // maximized MDI child window, based on the current size of the MDI
        // client window" - its client area the client's, AdjustWindowRectEx's
        // frame (no menu) outside it, whatever was proposed.
        const CLIENT_CLASS = 0x10400;
        const CLIENT_CREATE = 0x10500;
        const MINMAX = 0x10700;
        const { fns, memory } = setup({ heap: true });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const frame = await createWindow(fns, memory);
        memory.putString(CLIENT_CLASS, 'mdiclient');
        memory.putU32s(CLIENT_CREATE, [0, 0x100]);
        const client = await fns.CreateWindowExA.handler([0, CLIENT_CLASS, 0,
            WS_CHILD | WS_VISIBLE, 0, 0, 200, 160, frame, 1, HINSTANCE, CLIENT_CREATE]);
        const child = await fns.CreateMDIWindowA.handler([CLASS_NAME, TITLE, 0, 0, 0, 50, 40,
            client, HINSTANCE, 0]);
        fns.GetClientRect.handler([client, RECT_BUFFER]);
        const [width, height] = [memory.u32(RECT_BUFFER + 8), memory.u32(RECT_BUFFER + 12)];
        memory.putU32s(RECT_BUFFER, [0, 0, width, height]);
        fns.AdjustWindowRectEx.handler([RECT_BUFFER,
            fns.GetWindowLongA.handler([child, GWL_STYLE]), 0,
            fns.GetWindowLongA.handler([child, -20])]);
        const adjusted = [0, 4, 8, 12].map(at=>memory.u32(RECT_BUFFER + at) | 0);
        memory.putU32s(MINMAX, new Array(10).fill(0));
        await fns.DefMDIChildProcA.handler([child, 0x0024, 0, MINMAX]);
        assert.deepEqual([2, 3, 4, 5].map(at=>memory.u32(MINMAX + at * 4) | 0),
            [adjusted[2] - adjusted[0], adjusted[3] - adjusted[1], adjusted[0], adjusted[1]]);
    });

test('the CBT hook sees the styles asked for, the window edge following the frame, and '
    + 'WM_NCCREATE the ones the window manager settled', ()=>{
    // user32's window tests (test_window_styles): a top-level window always
    // clips its siblings and an overlapped one has a caption; a static edge
    // takes the place of the window edge only on a child or a popup; and a
    // layered window is one only once the hook has seen it.
    const WS_EX_DLGMODALFRAME = 0x1;
    const WS_EX_WINDOWEDGE = 0x100;
    const WS_EX_STATICEDGE = 0x20000;
    const WS_EX_LAYERED = 0x80000;
    const WS_POPUP = 0x80000000;
    const WS_CLIPSIBLINGS = 0x04000000;
    const WS_CAPTION = 0x00c00000;
    const WS_DLGFRAME = 0x00400000;
    const WS_THICKFRAME = 0x00040000;
    const GWL_EXSTYLE = -20;
    /** @type {any} */
    let table = null;
    /** @type {any[]} */
    const seen = [];
    /** @param {number} hwnd */
    const styles = hwnd=>[table.GetWindowLongA.handler([hwnd, GWL_STYLE]) >>> 0,
        table.GetWindowLongA.handler([hwnd, GWL_EXSTYLE]) >>> 0];
    const { memory, fns } = setup({
        heap: true,
        hookReply: (entry, args)=>{
            if (args[0] === HCBT_CREATEWND)
            {
                const create = memory.u32(args[2]);
                seen.push(['hook', ...styles(args[1]), memory.u32(create + CREATESTRUCT.style),
                    memory.u32(create + CREATESTRUCT.dwExStyle)]);
            }
            return 0;
        },
        reply: message=>{
            if (message.message === WM_NCCREATE)
            {
                seen.push(['nccreate', ...styles(message.hwnd),
                    memory.u32(message.lParam + CREATESTRUCT.style),
                    memory.u32(message.lParam + CREATESTRUCT.dwExStyle)]);
            }
            return message.message === WM_NCCREATE ? 1 : 0;
        },
    });
    table = fns;
    const hook = fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 0]);
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    memory.putString(TITLE, 'Main');
    /** @param {number} exStyle @param {number} style @param {number} [parent] */
    const make = (exStyle, style, parent = 0)=>fns.CreateWindowExA.handler([exStyle, CLASS_NAME,
        TITLE, style, 0, 0, 50, 50, parent, 0, HINSTANCE, 0]);

    const top = make(WS_EX_LAYERED, 0);
    assert.deepEqual(seen.splice(0), [
        ['hook', 0, 0, 0, WS_EX_LAYERED],
        ['nccreate', WS_CLIPSIBLINGS | WS_CAPTION, WS_EX_LAYERED | WS_EX_WINDOWEDGE, 0,
            WS_EX_LAYERED],
    ], 'an overlapped window: a caption, and with it the window edge');

    make(WS_EX_STATICEDGE | WS_EX_WINDOWEDGE, WS_POPUP | WS_DLGFRAME);
    assert.deepEqual(seen.splice(0).map(entry=>entry.slice(1, 3)), [
        [(WS_POPUP | WS_DLGFRAME) >>> 0, WS_EX_STATICEDGE],
        [(WS_POPUP | WS_DLGFRAME | WS_CLIPSIBLINGS) >>> 0, WS_EX_STATICEDGE],
    ], 'a popup: its siblings clipped, and the static edge instead of the window edge');

    const child = make(0, WS_CHILD | WS_THICKFRAME, top);
    assert.deepEqual(seen.splice(0).map(entry=>entry.slice(1, 3)), [
        [WS_CHILD | WS_THICKFRAME, WS_EX_WINDOWEDGE],
        [WS_CHILD | WS_THICKFRAME, WS_EX_WINDOWEDGE],
    ], 'a child: nothing added but the edge its frame has');

    fns.UnhookWindowsHookEx.handler([hook]);
    assert.deepEqual(styles(make(0, 0)), [WS_CLIPSIBLINGS | WS_CAPTION, WS_EX_WINDOWEDGE],
        'settled the same with no hook to show');

    // SetWindowLong: a top-level window keeps clipping its siblings, and the
    // window edge follows whichever style changes.
    fns.SetWindowLongA.handler([top, GWL_STYLE, 0]);
    assert.deepEqual(styles(top), [WS_CLIPSIBLINGS, WS_EX_LAYERED]);
    fns.SetWindowLongA.handler([top, GWL_EXSTYLE, WS_EX_DLGMODALFRAME]);
    assert.deepEqual(styles(top), [WS_CLIPSIBLINGS, WS_EX_DLGMODALFRAME | WS_EX_WINDOWEDGE]);
    fns.SetWindowLongA.handler([child, GWL_STYLE, WS_CHILD]);
    assert.deepEqual(styles(child), [WS_CHILD, 0], 'a child clips nothing it was not told to');
});

test('GetWindowText is WM_GETTEXT to the window, the buffer emptied first; '
    + 'InternalGetWindowText reads the text the window manager keeps', ()=>{
    // user32's window tests (test_gettext): the procedure's answer is the
    // length, terminated or not; no room is no message; a buffer that cannot
    // be written is no text rather than a fault.
    /** @type {any[]} */
    const asked = [];
    let mode = 'default';
    const context = setup({
        reply: message=>{
            if (message.message !== WM_GETTEXT)
            {
                return message.message === WM_NCCREATE ? 1 : 0;
            }
            asked.push([message.wParam, context.memory.bytes[message.lParam]]);
            if (mode === 'unterminated')
            {
                context.memory.writeMemory(message.lParam, Uint8Array.of(0x74, 0x65, 0x78, 0x74));
                return 4;
            }
            return 0;
        },
    });
    const { memory, fns } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);

    memory.bytes.fill(0x1c, TEXT_BUFFER, TEXT_BUFFER + 16);
    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 16]), 0,
        'the procedure answered nothing');
    assert.deepEqual(asked.splice(0), [[16, 0]], 'asked once, the buffer already emptied');
    assert.equal(memory.bytes[TEXT_BUFFER], 0);

    mode = 'unterminated';
    memory.bytes.fill(0x1c, TEXT_BUFFER, TEXT_BUFFER + 16);
    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 16]), 4);
    assert.deepEqual([...memory.bytes.subarray(TEXT_BUFFER, TEXT_BUFFER + 5)],
        [0x74, 0x65, 0x78, 0x74, 0x1c], 'what the procedure wrote, left unterminated');

    memory.bytes[TEXT_BUFFER] = 0x61;
    assert.equal(fns.GetWindowTextA.handler([hwnd, TEXT_BUFFER, 0]), 0);
    assert.equal(memory.bytes[TEXT_BUFFER], 0x61, 'no room: the buffer is not touched');
    assert.equal(fns.GetWindowTextA.handler([hwnd, 0xff000000, 16]), 0, 'nor is one not there');
    assert.deepEqual(asked, [[16, 0]], 'and neither asked the procedure');

    assert.equal(fns.InternalGetWindowText.handler([hwnd, TEXT_BUFFER, 16]), 4);
    assert.deepEqual([...memory.bytes.subarray(TEXT_BUFFER, TEXT_BUFFER + 10)],
        [0x4d, 0, 0x61, 0, 0x69, 0, 0x6e, 0, 0, 0], 'the title it was made with, wide');
});

/**
 * A frameless parent at the screen's corner, so its client coordinates are
 * the screen's, and children inside it made with the styles given.
 *
 * @param {number[]} styles
 */
function arrangedFamily(styles){
    const WS_POPUP = 0x80000000;
    const context = withWindow({ style: WS_POPUP, x: 0, y: 0, width: 600, height: 300 });
    const children = styles.map(style=>createWindow(context.fns, context.memory,
        { style, parent: context.hwnd, x: 100, y: 200, width: 200, height: 200 }));
    /** @param {number} hwnd */
    const rect = hwnd=>{
        context.fns.GetWindowRect.handler([hwnd, RECT_BUFFER]);
        return [0, 4, 8, 12].map(at=>context.memory.u32(RECT_BUFFER + at) | 0);
    };
    // The children from the top of their stacking down.
    const stacked = [];
    for (let at = context.fns.GetWindow.handler([context.hwnd, 5]); at !== 0;
        at = context.fns.GetWindow.handler([at, 2]))
    {
        stacked.push(at);
    }
    return { ...context, children, rect, stacked };
}

test('CascadeWindows steps the captioned visible children from the bottom of their stacking, '
    + 'and TileWindows lays them in columns from the top', ()=>{
    // user32's window tests (test_cascade_windows, test_tile_windows): a
    // caption and a dialog frame between steps, three quarters of the area
    // in size; as many columns as the square root of the count, rounded up,
    // or down with MDITILE_HORIZONTAL, the last columns a window longer.
    const SHOWN = WS_CHILD | WS_VISIBLE | 0x00c00000 | 0x00040000;
    const { fns, hwnd, children, rect, stacked } = arrangedFamily(
        [SHOWN, SHOWN, SHOWN, SHOWN & ~WS_VISIBLE, SHOWN & ~0x00800000]);
    const arranged = stacked.filter(child=>children.indexOf(child) < 3);
    const untouched = [100, 200, 300, 400];

    assert.equal(fns.CascadeWindows.handler([hwnd, 0, 0, 0, 0]), 3);
    const step = 19 + 3;
    assert.deepEqual([...arranged].reverse().map(rect), [
        [0, 0, 450, 225], [step, step, step + 450, step + 225],
        [2 * step, 2 * step, 2 * step + 450, 2 * step + 225]]);
    assert.deepEqual([rect(children[3]), rect(children[4])], [untouched, untouched],
        'neither the hidden child nor the one without a whole caption');

    assert.equal(fns.TileWindows.handler([hwnd, 0, 0, 0, 0]), 3);
    assert.deepEqual(arranged.map(rect),
        [[0, 0, 300, 300], [300, 0, 600, 150], [300, 150, 600, 300]], 'two columns, 1 and 2');
    assert.equal(fns.TileWindows.handler([hwnd, 1, 0, 0, 0]), 3);
    assert.deepEqual(arranged.map(rect),
        [[0, 0, 600, 100], [0, 100, 600, 200], [0, 200, 600, 300]], 'one column of wide ones');
    assert.equal(fns.CascadeWindows.handler([children[3], 0, 0, 0, 0]), 0, 'none to arrange');
});

test('ArrangeIconicWindows lines minimised children up as SPI_SETMINIMIZEDMETRICS says', ()=>{
    // user32's window tests (test_arrange_iconic_windows): from the corner
    // ARW_TOPLEFT names, rightwards, a minimised window's width and the
    // horizontal gap apart, the gaps in from the edges.
    const SPI_GETMINIMIZEDMETRICS = 0x002b;
    const SPI_SETMINIMIZEDMETRICS = 0x002c;
    const ARW_TOPLEFT = 2;
    const SHOWN = WS_CHILD | WS_VISIBLE | 0x00c00000;
    const { fns, hwnd, memory, children, rect } = arrangedFamily([SHOWN, SHOWN, SHOWN]);
    memory.putU32s(TEXT_BUFFER, [20, 100, 40, 3, ARW_TOPLEFT]);
    assert.equal(fns.SystemParametersInfoA.handler([SPI_SETMINIMIZEDMETRICS, 20, TEXT_BUFFER, 0]),
        1);
    assert.equal(fns.ArrangeIconicWindows.handler([hwnd]), 0, 'nothing minimised');

    fns.ShowWindow.handler([children[0], 6]);
    fns.ShowWindow.handler([children[2], 6]);
    assert.equal(fns.ArrangeIconicWindows.handler([hwnd]), 2);
    // SM_CXMINIMIZED is the width set and a three-pixel frame either side.
    assert.deepEqual([rect(children[0]).slice(0, 2), rect(children[2]).slice(0, 2)],
        [[40, 3], [40 + 106 + 40, 3]]);
    assert.deepEqual(rect(children[1]), [100, 200, 300, 400], 'the one not minimised stays');

    memory.putU32s(TEXT_BUFFER, [20, 0, 0, 0, 0]);
    assert.equal(fns.SystemParametersInfoA.handler([SPI_GETMINIMIZEDMETRICS, 20, TEXT_BUFFER, 0]),
        1);
    assert.deepEqual([4, 8, 12, 16].map(at=>memory.u32(TEXT_BUFFER + at)),
        [100, 40, 3, ARW_TOPLEFT]);
    memory.putU32s(TEXT_BUFFER, [19]);
    assert.equal(fns.SystemParametersInfoA.handler([SPI_GETMINIMIZEDMETRICS, 19, TEXT_BUFFER, 0]),
        0, 'a cbSize that is not the structure\'s');
});

test('DragDetect, with the left button down, takes the mouse until it leaves the drag '
    + 'rectangle round the point or the button comes up', async()=>{
    // user32's window tests (test_DragDetect): the point is in the window's
    // client coordinates, as the moves' are; SM_CXDRAG and SM_CYDRAG either
    // way of it is still no drag.
    const VK_LBUTTON = 0x01;
    const WM_MOUSEMOVE = 0x0200;
    const WM_LBUTTONUP = 0x0202;
    const { fns, hwnd, keys } = withWindow();
    assert.equal(fns.DragDetect.handler([hwnd, 0, 0]), 0, 'the button is up');

    keys.set(VK_LBUTTON, 0x8000);
    fns.PostMessageA.handler([hwnd, WM_MOUSEMOVE, 1, (4 << 16) | 4]);
    assert.equal(await fns.DragDetect.handler([hwnd, 0, 0]), 1);
    assert.equal(fns.GetCapture.handler(), 0, 'the capture given back');

    fns.PostMessageA.handler([hwnd, WM_MOUSEMOVE, 1, (3 << 16) | 3]);
    fns.PostMessageA.handler([hwnd, WM_LBUTTONUP, 0, 0]);
    assert.equal(await fns.DragDetect.handler([hwnd, 0, 0]), 0);
});

test('SetShellWindow names the desktop\'s shell window once, never a topmost one, and '
    + 'GetShellWindow answers it while it lives', ()=>{
    // user32's window tests (test_shell_window), on a desktop no shell made a
    // shell window for.
    const WS_EX_TOPMOST = 0x8;
    const { fns, hwnd, memory } = withWindow();
    const other = createWindow(fns, memory);
    memory.putString(TITLE, 'Topmost');
    const topmost = fns.CreateWindowExA.handler([WS_EX_TOPMOST, CLASS_NAME, TITLE, 0, 0, 0, 10,
        10, 0, 0, HINSTANCE, 0]);
    assert.equal(fns.GetShellWindow.handler(), 0);
    assert.equal(fns.SetShellWindow.handler([topmost]), 0, 'not a topmost window');
    assert.equal(fns.SetShellWindow.handler([hwnd]), 1);
    assert.equal(fns.GetShellWindow.handler(), hwnd);
    assert.equal(fns.SetShellWindow.handler([other]), 0, 'once');
    assert.equal(fns.GetWindow.handler([hwnd, 2]), 0, 'at the bottom of the stacking');
    fns.DestroyWindow.handler([hwnd]);
    assert.equal(fns.GetShellWindow.handler(), 0);
    assert.equal(fns.SetShellWindow.handler([other]), 1, 'and named again once it is gone');
});

test('an MDI child brought to the top is told WM_CHILDACTIVATE and becomes the active one; '
    + 'ShowWindow alone does not make it so, nor does a disabled child become it', async()=>{
    // user32's message tests: ShowWindow(SW_SHOWNORMAL) of an MDI child is
    // WmShowChildSeq, no activation; SetWindowPos without SWP_NOACTIVATE
    // sends WM_CHILDACTIVATE (WmShowChildSeq_2), which DefMDIChildProc answers
    // by activating an enabled child (WmChildActivateWindowSeq) and not a
    // disabled one. MFC shows a document's frame this way, BringWindowToTop
    // and then ShowWindow, and routes its commands to the active child.
    const WM_MDIGETACTIVE = 0x0229;
    const WM_CHILDACTIVATE = 0x0022;
    const WS_DISABLED = 0x08000000;
    const CLIENT_CLASS = 0x10400;
    const CLIENT_CREATE = 0x10500;
    /** @type {any} */
    let table = null;
    let client = 0;
    /** @type {number[]} */
    const told = [];
    const { fns, memory } = setup({ heap: true, reply: message=>{
        if (message.message === WM_CHILDACTIVATE)
        {
            told.push(message.hwnd);
        }
        // An MDI child's procedure leaves the rest to DefMDIChildProc.
        if (client !== 0 && table.GetParent.handler([message.hwnd]) === client)
        {
            return table.DefMDIChildProcA.handler([message.hwnd, message.message,
                message.wParam, message.lParam]);
        }
        return message.message === WM_NCCREATE ? 1 : 0;
    } });
    table = fns;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const frame = await createWindow(fns, memory);
    memory.putString(CLIENT_CLASS, 'mdiclient');
    memory.putU32s(CLIENT_CREATE, [0, 0x100]);
    client = await fns.CreateWindowExA.handler([0, CLIENT_CLASS, 0,
        WS_CHILD | WS_VISIBLE | 0x1, 0, 0, 200, 160, frame, 1, HINSTANCE, CLIENT_CREATE]);
    const active = ()=>fns.SendMessageA.handler([client, WM_MDIGETACTIVE, 0, 0]);
    const hidden = await fns.CreateMDIWindowA.handler([CLASS_NAME, TITLE, 0, 0, 0, 50, 40,
        client, HINSTANCE, 0]);
    const disabled = await fns.CreateMDIWindowA.handler([CLASS_NAME, TITLE, WS_DISABLED,
        0, 0, 50, 40, client, HINSTANCE, 0]);

    await fns.ShowWindow.handler([hidden, 1]);
    assert.equal(await active(), 0, 'shown, and still not the active child');
    await fns.BringWindowToTop.handler([disabled]);
    assert.deepEqual(told.splice(0), [disabled]);
    assert.equal(await active(), 0, 'a disabled child is told and stays as it is');
    await fns.BringWindowToTop.handler([hidden]);
    assert.deepEqual(told.splice(0), [hidden]);
    assert.equal(await active(), hidden);
    await fns.SetWindowPos.handler([hidden, 0, 1, 1, 0, 0, 0x0001 | 0x0004 | 0x0010]);
    assert.deepEqual(told, [], 'SWP_NOACTIVATE: nothing said');
});

test('Alt+F4 and the close box are the window menu\'s Close, where there is one', async()=>{
    // The menu's own text names the shortcut (Close, Alt+F4); a CS_NOCLOSE class has no Close.
    const [SYSKEYDOWN, SYSCOMMAND, CLOSE, NCLBUTTONDOWN] = [0x0104, 0x0112, 0x0010, 0x00a1];
    const [F4, SC_CLOSE, HTCLOSE, ALT_HELD, CS_NOCLOSE] = [0x73, 0xf060, 20, 0x20000000, 0x200];
    /** @type {number[][]} */
    const seen = [];
    const { fns, memory, queue } = listening(({ hwnd, message, wParam })=>{
        if (message === SYSCOMMAND || message === CLOSE)
        {
            seen.push([hwnd, message, wParam & 0xfff0]);
        }
        return message === CLOSE ? 0 : undefined;
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const child = createWindow(fns, memory, { style: WS_VISIBLE | WS_CHILD, parent: hwnd });
    /** @param {number} to @param {number} message @param {number} wParam @param {number} lParam */
    const told = async(to, message, wParam, lParam)=>{
        seen.length = 0;
        await fns.SendMessageA.handler([to, message, wParam, lParam]);
        const posted = queue.peek({ hwnd: null, first: SYSCOMMAND, last: SYSCOMMAND,
            remove: true });
        if (posted)
        {
            await fns.SendMessageA.handler([posted.hwnd, SYSCOMMAND, posted.wParam, 0]);
        }
        return seen.splice(0);
    };
    // The key's command is posted: it waits behind what is in the queue already.
    await fns.SendMessageA.handler([child, SYSKEYDOWN, F4, ALT_HELD]);
    assert.deepEqual(seen, [], 'nothing inside the key\'s own message');
    const waiting = queue.peek({ hwnd: null, first: 0, last: 0, remove: true });
    assert.deepEqual([waiting?.hwnd, waiting?.message, waiting?.wParam],
        [hwnd, SYSCOMMAND, SC_CLOSE]);
    const closed = [[hwnd, SYSCOMMAND, SC_CLOSE], [hwnd, CLOSE, 0]];
    assert.deepEqual(await told(hwnd, SYSKEYDOWN, F4, ALT_HELD), closed);
    assert.deepEqual(await told(child, SYSKEYDOWN, F4, ALT_HELD), closed, 'the top-level window');
    assert.deepEqual(await told(hwnd, NCLBUTTONDOWN, HTCLOSE, 0), closed);
    assert.deepEqual(await told(hwnd, SYSKEYDOWN, F4, 0), [], 'F4 with nobody focused, no Alt');
    const menu = fns.GetSystemMenu.handler([hwnd, 0]);
    for (const [what, change, back] of /** @type {[string, () => any, () => any][]} */ ([
        ['grayed', ()=>fns.EnableMenuItem.handler([menu, SC_CLOSE, 1]),
            ()=>fns.EnableMenuItem.handler([menu, SC_CLOSE, 0])],
        ['taken out', ()=>fns.DeleteMenu.handler([menu, SC_CLOSE, 0]),
            ()=>fns.GetSystemMenu.handler([hwnd, 1])],
        ['of a CS_NOCLOSE class', ()=>fns.SetClassLongA.handler([hwnd, -26, CS_NOCLOSE]),
            ()=>fns.SetClassLongA.handler([hwnd, -26, 0])]]))
    {
        change();
        assert.deepEqual(await told(hwnd, SYSKEYDOWN, F4, ALT_HELD), [], what);
        assert.deepEqual(await told(hwnd, NCLBUTTONDOWN, HTCLOSE, 0), [], what);
        back();
        assert.deepEqual(await told(hwnd, SYSKEYDOWN, F4, ALT_HELD), closed, `not ${what} again`);
    }
});

test('Ctrl+F6 moves to the next MDI child though Ctrl is up by the time it is taken', async()=>{
    const [CLIENT_CLASS, CLIENT_CREATE] = [0x10400, 0x10500];
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        const { fns, memory, queue } = setup({ heap: true, pointerSize,
            reply: ({ message })=>(message === WM_NCCREATE ? 1 : 0) });
        memory.putString(CLASS_NAME, 'MainWnd');
        memory.putU32s(CLASS_STRUCT, pointerSize === 4 ? [0x0003, WNDPROC, 0, 0, HINSTANCE, 0, 0,
            0, 0, CLASS_NAME] : [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            CLASS_NAME, 0]);
        assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
        const frame = await createWindow(fns, memory);
        memory.putString(CLIENT_CLASS, 'mdiclient');
        memory.putU32s(CLIENT_CREATE, [0, pointerSize === 4 ? 0x100 : 0, 0x100, 0]);
        const client = await fns.CreateWindowExA.handler([0, CLIENT_CLASS, 0,
            WS_CHILD | WS_VISIBLE, 0, 0, 200, 160, frame, 1, HINSTANCE, CLIENT_CREATE]);
        assert.notEqual(await fns.CreateMDIWindowA.handler([CLASS_NAME, TITLE, WS_VISIBLE, 0, 0,
            50, 40, client, HINSTANCE, 0]), 0);
        /** The chord's messages, and what each was to the client. @param {number[][]} keys */
        const told = async keys=>{
            keys.forEach(([message, wParam])=>queue.post({ hwnd: 0, message, wParam, lParam: 0,
                x: 0, y: 0 }));
            const answers = [];
            while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) !== 0)
            {
                answers.push(await fns.TranslateMDISysAccel.handler([client, MSG_BUFFER]));
            }
            return answers.slice(0, keys.length);
        };
        const [down, up, control, F6] = [WM_KEYDOWN, 0x0101, 0x11, 0x75];
        assert.deepEqual(await told([[down, control], [down, F6], [up, F6], [up, control]]),
            [0, 1, 0, 0], `${pointerSize}`);
        assert.deepEqual(await told([[down, F6], [up, F6]]), [0, 0], 'and F6 alone is none');
    }
});

test('a Shift let go in another thread\'s window is up for the first when the person comes back',
    async()=>{
        const [SHIFT, LEFT_SHIFT, A] = [0x10, 0xa0, 0x41];
        for (const pointerSize of /** @type {const} */ ([4, 8]))
        {
            for (const destroyed of [false, true])
            {
                const [first, second] = [{ id: 0x104 }, { id: 0x108 }];
                const caller = { current: /** @type {any} */ (first) };
                const { fns, memory, queue, keys } = setup({ heap: true, pointerSize, caller,
                    reply: ({ message })=>(message === WM_NCCREATE ? 1 : 0) });
                memory.putString(CLASS_NAME, 'MainWnd');
                memory.putU32s(CLASS_STRUCT, pointerSize === 4 ? [0x0003, WNDPROC, 0, 0, HINSTANCE,
                    0, 0, 0, 0, CLASS_NAME] : [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0, 0, 0,
                    0, 0, 0, 0, 0, CLASS_NAME, 0]);
                assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
                const own = await createWindow(fns, memory, { style: WS_VISIBLE });
                caller.current = second;
                const other = await createWindow(fns, memory, { style: WS_VISIBLE });
                /**
                 * A key of the keyboard's: it has moved before the message is posted.
                 *
                 * @param {number} vk @param {boolean} down
                 */
                const key = (vk, down)=>{
                    for (const each of vk === SHIFT ? [SHIFT, LEFT_SHIFT] : [vk])
                    {
                        keys.set(each, down ? 0x8000 : 0);
                    }
                    queue.post({ hwnd: 0, message: down ? WM_KEYDOWN : 0x0101, wParam: vk,
                        lParam: 0x00010001, x: 0, y: 0 });
                };
                /** The characters the thread's loop takes. */
                const typed = ()=>{
                    let text = '';
                    while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0x100, 0x108, PM_REMOVE]) !== 0)
                    {
                        const [message, wParam] = [pointerSize, pointerSize * 2].map(at=>
                            memory.guest.u32(MSG_BUFFER + at));
                        text += message === 0x0102 ? String.fromCharCode(wParam) : '';
                        fns.TranslateMessage.handler([MSG_BUFFER]);
                    }
                    return text;
                };
                const told = `${pointerSize}, ${destroyed ? 'its window gone' : 'untaken'}`;
                /** @param {{ id: number }} thread @param {number} hwnd */
                const focus = async(thread, hwnd)=>{
                    caller.current = thread;
                    await fns.SetForegroundWindow.handler([hwnd]);
                    await fns.SetFocus.handler([hwnd]);
                    assert.equal(fns.GetFocus.handler(), hwnd);
                };
                await focus(first, own);
                key(SHIFT, true);
                key(A, true);
                assert.equal(typed(), 'A', told);
                await focus(second, other);
                key(SHIFT, false);
                if (destroyed)
                {
                    await fns.DestroyWindow.handler([other]);
                }
                await focus(first, own);
                key(A, true);
                assert.equal(typed(), 'a', told);
                assert.equal(fns.GetKeyState.handler([SHIFT]) & 0x8000, 0);
            }
        }
    });

test('Shift+F10 and the Menu key ask for the context menu without a mouse', async()=>{
    // msg.c WmShiftF10Seq: sent to the window inside the key's own message, at (-1, -1), and F10
    // let go is still the menu's key. WmVkAppsSeq: the Menu key's is posted once it is let go.
    const [KEYDOWN, KEYUP, SYSKEYDOWN, SYSKEYUP] = [0x0100, 0x0101, 0x0104, 0x0105];
    const [SYSCOMMAND, CONTEXTMENU] = [0x0112, 0x007b];
    const [SHIFT, F10, APPS, SC_KEYMENU] = [0x10, 0x79, 0x5d, 0xf100];
    const NOWHERE = 0xffffffff;
    /** @type {number[][]} */
    const seen = [];
    const { fns, memory, queue } = listening(({ hwnd, message, wParam, lParam })=>{
        if (message === SYSCOMMAND || message === CONTEXTMENU)
        {
            seen.push([hwnd, message, wParam >>> 0, lParam >>> 0]);
            return 0;
        }
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const child = createWindow(fns, memory, { style: WS_VISIBLE | WS_CHILD, parent: hwnd });
    const send = (/** @type {number} */ message, /** @type {number} */ key)=>
        fns.SendMessageA.handler([child, message, key, 1]);
    /** @param {number} down */
    const shift = down=>{
        const keys = new Uint8Array(256);
        keys[SHIFT] = down;
        queue.setSyncedKeyboard(keys);
    };
    await send(SYSKEYDOWN, F10);
    assert.deepEqual(seen, [], 'F10 alone asks for none');
    shift(0x80);
    await send(SYSKEYDOWN, F10);
    assert.deepEqual(seen.splice(0), [[child, CONTEXTMENU, child, NOWHERE]]);
    await send(SYSKEYUP, F10);
    assert.deepEqual(seen.splice(0), [[hwnd, SYSCOMMAND, SC_KEYMENU, 0]]);
    shift(0);

    await send(KEYDOWN, APPS);
    await send(KEYUP, APPS);
    assert.deepEqual(seen, [], 'posted, not sent');
    const posted = queue.peek({ hwnd: null, first: CONTEXTMENU, last: CONTEXTMENU,
        remove: true });
    assert.deepEqual([posted?.hwnd, posted?.wParam, (posted?.lParam ?? 0) >>> 0],
        [child, child, NOWHERE]);
    await send(KEYUP, F10);
    assert.equal(queue.peek({ hwnd: null, first: CONTEXTMENU, last: CONTEXTMENU,
        remove: true }), null);
});

test('a window draws around a sibling over a child that clips its siblings, and its children'
    + ' under WS_CLIPCHILDREN, and under a top-level window over it', ()=>{
    // Inside one top-level window a visible region leaves out what is over
    // it there. A dialog in front of the program's main window is a surface
    // of its own: the main window's controls draw all of themselves under
    // it, and the screen is composed with the dialog on top.
    const WS_POPUP = 0x80000000;
    const WS_CLIPSIBLINGS = 0x04000000;
    const WS_CLIPCHILDREN = 0x02000000;
    const { fns, memory, hwnd, clips } = withWindow({ paint: true,
        style: WS_POPUP | WS_VISIBLE | WS_CLIPCHILDREN, x: 0, y: 0, width: 200, height: 100 });
    const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd,
        x: 0, y: 0, width: 100, height: 50 });
    /** @param {number} window */
    const clipOf = window=>{
        fns.ReleaseDC.handler([window, fns.GetDC.handler([window])]);
        return clips.at(-1);
    };
    assert.deepEqual(clipOf(child), [{ left: 0, top: 0, right: 100, bottom: 50 }],
        'nothing over it yet');

    const dialog = { left: 50, top: 25, right: 150, bottom: 125 };
    createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE, parent: hwnd,
        x: dialog.left, y: dialog.top, width: 100, height: 100 });
    assert.deepEqual(clipOf(child), [{ left: 0, top: 0, right: 100, bottom: 50 }],
        'the owned dialog over its corner takes nothing of it');

    // Created after it, so beneath it: one that clips its siblings is cut
    // where the first child lies over it, one that does not is not.
    const clipping = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS,
        parent: hwnd, x: 80, y: 0, width: 40, height: 20 });
    assert.deepEqual(clipOf(clipping), [{ left: 20, top: 0, right: 40, bottom: 20 }]);
    const plain = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd,
        x: 80, y: 0, width: 40, height: 20 });
    assert.deepEqual(clipOf(plain), [{ left: 0, top: 0, right: 40, bottom: 20 }]);

    /** @param {any} a @param {any} b */
    const overlaps = (a, b)=>a.left < b.right && b.left < a.right && a.top < b.bottom
        && b.top < a.bottom;
    const main = clipOf(hwnd);
    const covered = [{ left: 0, top: 0, right: 100, bottom: 50 },
        { left: 80, top: 0, right: 120, bottom: 20 }];
    assert.ok(main.length > 0, 'the main window still draws somewhere');
    assert.ok(main.every((/** @type {any} */ piece)=>covered.every(cover=>!overlaps(piece, cover))),
        'but not over its children');
    const area = main.reduce((/** @type {number} */ sum, /** @type {any} */ piece)=>
        sum + (piece.right - piece.left) * (piece.bottom - piece.top), 0);
    assert.equal(area, 200 * 100 - 100 * 50 - 20 * 20,
        'and everywhere else in its client area, under the dialog too');
});

test('SetWindowPos asks the window first, applies what it answers, and tells it what changed',
    async()=>{
        // A framework keeps its own copy of a window's bounds and updates it
        // from WM_WINDOWPOSCHANGED; one whose copy never moves makes the
        // window again at the size it started with. The sequence is Wine's
        // message tests' (WmSWP_ResizeSeq): WM_WINDOWPOSCHANGING, which may
        // change the WINDOWPOS, then WM_WINDOWPOSCHANGED, which DefWindowProc
        // turns into WM_MOVE and WM_SIZE for what of the client area changed.
        const SWP_NOSIZE = 0x0001;
        const SWP_NOZORDER = 0x0004;
        const SWP_NOACTIVATE = 0x0010;
        const SWP_NOCLIENTSIZE = 0x0800;
        const WS_POPUP = 0x80000000;
        /** @type {any} */
        let table = null;
        /** @type {any[]} */
        const heard = [];
        const { fns, memory } = setup({ heap: true, reply: message=>{
            if (message.message === WM_WINDOWPOSCHANGING)
            {
                heard.push(['changing',
                    ...[2, 3, 4, 5].map(at=>memory.u32(message.lParam + at * 4))]);
                // The window holds its height to 77, as a constraint would.
                memory.putU32s(message.lParam + 20, [77]);
                return 0;
            }
            if (message.message === WM_WINDOWPOSCHANGED)
            {
                heard.push(['changed', ...[2, 3, 4, 5, 6].map(at=>
                    memory.u32(message.lParam + at * 4))]);
                return table.DefWindowProcA.handler([message.hwnd, message.message,
                    message.wParam, message.lParam]);
            }
            if (message.message === WM_MOVE || message.message === WM_SIZE)
            {
                heard.push([message.message === WM_MOVE ? 'move' : 'size',
                    message.lParam & 0xffff, message.lParam >>> 16]);
            }
            return message.message === WM_NCCREATE ? 1 : 0;
        } });
        table = fns;
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const hwnd = await createWindow(fns, memory, { style: WS_POPUP });
        heard.length = 0;

        await fns.SetWindowPos.handler([hwnd, 0, 30, 40, 100, 50, SWP_NOZORDER | SWP_NOACTIVATE]);
        assert.deepEqual(heard.splice(0), [
            ['changing', 30, 40, 100, 50],
            ['changed', 30, 40, 100, 77, SWP_NOZORDER | SWP_NOACTIVATE],
            ['move', 30, 40],
            ['size', 100, 77],
        ]);
        await fns.GetWindowRect.handler([hwnd, 0x900]);
        assert.deepEqual([0, 1, 2, 3].map(at=>memory.u32(0x900 + at * 4)), [30, 40, 130, 117],
            'the height the window answered');

        await fns.SetWindowPos.handler([hwnd, 0, 30, 40, 100, 50, SWP_NOZORDER | SWP_NOACTIVATE]);
        assert.deepEqual(heard.splice(0), [['changing', 30, 40, 100, 50]],
            'asked, and nothing changed: nothing told');

        await fns.MoveWindow.handler([hwnd, 35, 40, 100, 77, 1]);
        assert.deepEqual(heard.splice(0), [
            ['changing', 35, 40, 100, 77],
            ['changed', 35, 40, 100, 77, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSIZE
                | SWP_NOCLIENTSIZE],
            ['move', 35, 40],
        ], 'a move alone is no size');
    });

test('a window minimised goes off the screen with no client area, and comes back restored',
    async()=>{
        // WM_SIZE tells the state whatever the size did: SWP_STATECHANGED in
        // WM_WINDOWPOSCHANGED (msg.c WmShowMinOverlappedSeq; d3d9 test_wndproc's
        // sc_restore_messages, sc_minimize_messages).
        const SW_MINIMIZE = 6;
        const SW_RESTORE = 9;
        const SWP_STATECHANGED = 0x8000;
        const WS_POPUP = 0x80000000;
        /** @type {any} */
        let table = null;
        /** @type {any[]} */
        const heard = [];
        const { fns, memory } = setup({ heap: true, reply: message=>{
            if (message.message === WM_WINDOWPOSCHANGED)
            {
                heard.push(['changed', ...[2, 3, 4, 5].map(at=>memory.u32(message.lParam + at * 4)
                    | 0), (memory.u32(message.lParam + 24) & SWP_STATECHANGED) !== 0]);
                return table.DefWindowProcA.handler([message.hwnd, message.message,
                    message.wParam, message.lParam]);
            }
            if (message.message === WM_SIZE)
            {
                heard.push(['size', message.wParam, message.lParam & 0xffff,
                    message.lParam >>> 16]);
            }
            return message.message === WM_NCCREATE ? 1 : 0;
        } });
        table = fns;
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const hwnd = await createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE });
        await fns.SetWindowPos.handler([hwnd, 0, 30, 40, 100, 50, 0x14]);
        heard.length = 0;

        await fns.ShowWindow.handler([hwnd, SW_MINIMIZE]);
        assert.equal(fns.IsIconic.handler([hwnd]), 1);
        const changed = heard.find(([what])=>what === 'changed');
        assert.deepEqual(changed?.slice(1, 3), [-32000, -32000], 'where Windows keeps icons');
        assert.equal(changed?.[5], true, 'a change of state');
        assert.deepEqual(heard.find(([what])=>what === 'size'), ['size', 1, 0, 0],
            'SIZE_MINIMIZED, and no client area');
        heard.length = 0;

        await fns.ShowWindow.handler([hwnd, SW_RESTORE]);
        assert.deepEqual(heard.find(([what])=>what === 'changed')?.slice(1),
            [30, 40, 100, 50, true], 'back where it was');
        assert.deepEqual(heard.find(([what])=>what === 'size'), ['size', 0, 100, 50]);
        await fns.GetWindowRect.handler([hwnd, 0x900]);
        assert.deepEqual([0, 1, 2, 3].map(at=>memory.u32(0x900 + at * 4)), [30, 40, 130, 90]);
    });

test('a window made maximised or minimised is made in its place, then put in that state',
    async()=>{
        // msg.c WmCreateMaxPopupSeq: WM_SIZE (SIZE_RESTORED) and WM_MOVE for
        // the place it was made in, then the state: WM_WINDOWPOSCHANGED with
        // SWP_STATECHANGED and the default procedure's WM_SIZE for it.
        const WS_MAXIMIZE = 0x01000000;
        const WS_MINIMIZE = 0x20000000;
        const WS_POPUP = 0x80000000;
        const SWP_STATECHANGED = 0x8000;
        /** @type {any} */
        let table = null;
        /** @type {any[]} */
        const heard = [];
        const { fns, memory } = setup({ heap: true, reply: message=>{
            if (message.message === WM_WINDOWPOSCHANGED)
            {
                heard.push(['changed', (memory.u32(message.lParam + 24) & SWP_STATECHANGED) !== 0]);
                return table.DefWindowProcA.handler([message.hwnd, message.message,
                    message.wParam, message.lParam]);
            }
            if (message.message === WM_SIZE)
            {
                heard.push(['size', message.wParam]);
            }
            return message.message === WM_NCCREATE ? 1 : 0;
        } });
        table = fns;
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const zoomed = await createWindow(fns, memory, { style: WS_POPUP | WS_MAXIMIZE });
        assert.deepEqual(heard.splice(0), [['size', 0], ['changed', true], ['size', 2]],
            'made restored, then maximised');
        assert.equal(fns.IsZoomed.handler([zoomed]), 1);
        await fns.GetWindowRect.handler([zoomed, 0x900]);
        assert.deepEqual([0, 1].map(at=>memory.u32(0x900 + at * 4)), [0, 0],
            'over the screen, a popup having no edges');

        const iconic = await createWindow(fns, memory, { style: WS_POPUP | WS_MINIMIZE });
        assert.deepEqual(heard.splice(0), [['size', 0], ['changed', true], ['size', 1]]);
        assert.equal(fns.IsIconic.handler([iconic]), 1);
        await fns.GetWindowRect.handler([iconic, 0x900]);
        assert.equal(memory.u32(0x900) | 0, -32000);
        await fns.ShowWindow.handler([iconic, 9]);
        await fns.GetWindowRect.handler([iconic, 0x900]);
        assert.deepEqual([0, 1, 2, 3].map(at=>memory.u32(0x900 + at * 4)), [10, 20, 310, 220],
            'restored, where it was made');
    });

test('SetWindowPos with HWND_TOPMOST puts a window in the topmost band, HWND_NOTOPMOST out of it',
    async()=>{
        const GWL_EXSTYLE = -20;
        const WS_EX_TOPMOST = 0x8;
        const SWP_NOSIZE_NOMOVE = 0x3;
        const { fns, memory } = setup({ heap: true });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const hwnd = await createWindow(fns, memory, { style: WS_VISIBLE });
        await fns.SetWindowPos.handler([hwnd, 0xffffffff, 0, 0, 0, 0, SWP_NOSIZE_NOMOVE]);
        assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_EXSTYLE]) & WS_EX_TOPMOST,
            WS_EX_TOPMOST);
        await fns.SetWindowPos.handler([hwnd, 0xfffffffe, 0, 0, 0, 0, SWP_NOSIZE_NOMOVE]);
        assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_EXSTYLE]) & WS_EX_TOPMOST, 0);
    });

// --- what the run's window manager is told ---

/**
 * The gate of what a process tells the run: seeded
 * sequences of the calls that change a window, and after each the run's
 * manager holds every window of the process as its user32 does -- rectangle,
 * client area, visibility, title, styles, parent and owner -- and the
 * process's top-level windows in its order, and nothing it does not hold;
 * and its focus is the run's one focus.
 */
for (const seed of [1, 2, 3, 4, 5, 6, 7, 8])
{
    test(`the run's window manager holds every window as its process does (seed ${seed})`,
        async()=>{
            let state = seed;
            /** @param {number} below */
            const next = below=>{
                state ^= state << 13;
                state ^= state >>> 17;
                state ^= state << 5;
                return (state >>> 0) % below;
            };
            const directory = testDirectory();
            const { memory, fns, service } = setup({ directory, memorySize: 0x14000 });
            putClass(memory);
            fns.RegisterClassA.handler([CLASS_STRUCT]);
            const WS_POPUP = 0x80000000 | 0;
            const WS_DISABLED = 0x08000000;
            const WS_OVERLAPPEDWINDOW = 0x00cf0000;
            const WS_EX_TOPMOST = 0x8;
            const GWL_EXSTYLE = -20;
            const PLACEMENT = 0x13000;
            /** @type {number[]} */
            let alive = [];
            /** @param {number} hwnd */
            const isChildWindow = hwnd=>(fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) & WS_CHILD)
                !== 0;
            const any = ()=>alive[next(alive.length)];
            const operations = [
                ()=>{
                    const owner = alive.length > 0 && next(3) === 0 ? any() : 0;
                    const style = (next(2) ? WS_OVERLAPPEDWINDOW : WS_POPUP)
                        | (next(3) ? WS_VISIBLE : 0);
                    return createWindow(fns, memory, { style, parent: owner, x: next(400),
                        y: next(300), width: 50 + next(300), height: 40 + next(200) });
                },
                ()=>(alive.length === 0 ? 0 : createWindow(fns, memory, {
                    style: WS_CHILD | (next(3) ? WS_VISIBLE : 0), parent: any(), x: next(100),
                    y: next(80), width: 10 + next(100), height: 10 + next(80) })),
                ()=>{
                    const hwnd = any();
                    const after = [0, 1, any() ?? 0, 0xffffffff, 0xfffffffe][next(5)];
                    const flags = [0x1, 0x2, 0x4, 0x10, 0x40, 0x80].filter(()=>next(3) === 0)
                        .reduce((sum, flag)=>sum | flag, 0);
                    return fns.SetWindowPos.handler([hwnd, after, next(500) - 50, next(400) - 50,
                        20 + next(300), 20 + next(200), flags]);
                },
                ()=>fns.ShowWindow.handler([any(), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9][next(10)]]),
                ()=>fns.MoveWindow.handler([any(), next(300), next(300), 30 + next(200),
                    30 + next(200), next(2)]),
                ()=>{
                    memory.putString(TEXT_BUFFER, `title ${next(1000)}`);
                    return fns.SetWindowTextA.handler([any(), TEXT_BUFFER]);
                },
                ()=>{
                    const hwnd = any();
                    const style = fns.GetWindowLongA.handler([hwnd, GWL_STYLE]);
                    const flip = [WS_VISIBLE, WS_DISABLED][next(2)];
                    return fns.SetWindowLongA.handler([hwnd, GWL_STYLE, style ^ flip]);
                },
                ()=>{
                    const hwnd = any();
                    const exStyle = fns.GetWindowLongA.handler([hwnd, GWL_EXSTYLE]);
                    return isChildWindow(hwnd) ? 0
                        : fns.SetWindowLongA.handler([hwnd, GWL_EXSTYLE, exStyle ^ WS_EX_TOPMOST]);
                },
                ()=>{
                    const left = next(300);
                    const top = next(300);
                    memory.putU32s(PLACEMENT, [44, 0, 1, 0, 0, 0, 0, left, top,
                        left + 20 + next(200), top + 20 + next(200)]);
                    return fns.SetWindowPlacement.handler([any(), PLACEMENT]);
                },
                ()=>fns.BringWindowToTop.handler([any()]),
                ()=>(next(4) === 0 ? fns.DestroyWindow.handler([any()]) : 0),
                ()=>fns.SetFocus.handler([next(5) === 0 ? 0 : any()]),
                ()=>fns.SetActiveWindow.handler([any()]),
            ];
            for (let step = 0; step < 120; step++)
            {
                const which = alive.length === 0 ? 0 : next(operations.length);
                const made = await operations[which]();
                if (which <= 1 && made)
                {
                    alive.push(made >>> 0);
                }
                const listed = service.list();
                alive = listed.map(each=>Number(each.hwnd));
                const manager = directory.manager;
                for (const each of listed)
                {
                    const held = manager.get(Number(each.hwnd));
                    const where = `step ${step}, operation ${which}, window ${each.hwnd}`;
                    assert.ok(held, `${where}: the run has it`);
                    assert.deepEqual(held.rect, each.rect, `${where}: its rectangle`);
                    assert.deepEqual(held.client, each.client, `${where}: its client area`);
                    assert.equal(held.title, each.title, `${where}: its title`);
                    assert.equal(`0x${held.style.toString(16)}`, each.style, `${where}: style`);
                    assert.equal(`0x${held.exStyle.toString(16)}`, each.exStyle,
                        `${where}: its extended style`);
                    assert.equal(held.parent !== 0, each.child, `${where}: whether it is a child`);
                }
                const own = new Set(listed.map(each=>Number(each.hwnd)));
                const heldHere = [...manager.topLevel(), ...listed.flatMap(each=>
                    manager.children(Number(each.hwnd)))];
                assert.ok(heldHere.every(each=>own.has(each.hwnd)),
                    `step ${step}: the run holds no window the process does not`);
                const order = listed.filter(each=>!each.child).map(each=>Number(each.hwnd))
                    .reverse();
                assert.deepEqual(manager.topLevel().map(each=>each.hwnd), order,
                    `step ${step}, operation ${which}: the top-level windows in the run's order`);
                assert.equal(manager.focus(), /** @type {any} */ (fns.GetFocus).handler([]) >>> 0,
                    `step ${step}, operation ${which}: the focus is the run's`);
            }
        });
}

test('another program\'s window taking the foreground is the run\'s, and both programs are'
    + ' told, each naming the other', async()=>{
    const WM_ACTIVATE = 0x0006;
    const WM_ACTIVATEAPP = 0x001c;
    const WA_INACTIVE = 0;
    const directory = testDirectory();
    // Threads with identifiers, as the scheduler's are: a message from
    // another process waits in the queue of the thread it names.
    const first = setup({ directory, processId: 0x100, hookReply: ()=>1,
        caller: { current: { name: 'main', id: 0x104 } } });
    const second = setup({ directory, processId: 0x200,
        caller: { current: { name: 'other', id: 0x204 } } });
    for (const each of [first, second])
    {
        putClass(each.memory);
        each.fns.RegisterClassA.handler([CLASS_STRUCT]);
    }
    const mine = createWindow(first.fns, first.memory, { style: WS_VISIBLE, x: 0, y: 0,
        width: 300, height: 300 });
    await first.fns.SetForegroundWindow.handler([mine]);
    /** @type {number[]} */
    const activations = [];
    first.service.whenActivationMoves?.(hwnd=>activations.push(hwnd));
    // A visible top-level window is activated as it is made.
    second.dispatched.length = 0;
    const theirs = createWindow(second.fns, second.memory, { style: WS_VISIBLE, x: 200, y: 200,
        width: 300, height: 300 });
    await second.fns.SetForegroundWindow.handler([theirs]);
    await Promise.resolve();

    assert.equal(first.fns.GetForegroundWindow.handler(), theirs, 'the run\'s foreground');
    assert.deepEqual([activations[0], activations.at(-1)], [mine, 0], 'none of its own active');
    assert.equal(second.fns.GetForegroundWindow.handler(), theirs);
    assert.equal(first.fns.GetActiveWindow.handler(), 0, 'no window of the first is active');
    assert.equal(first.service.deactivated(), true);
    const firstThread = directory.stateOf(mine)?.threadId;
    const secondThread = directory.stateOf(theirs)?.threadId;
    /** @param {any[]} list @param {number} message */
    const of = (list, message)=>list.filter(each=>each.message === message)
        .map(each=>[each.hwnd, each.wParam, each.lParam]);
    assert.deepEqual(of(second.dispatched, WM_ACTIVATEAPP), [[theirs, 1, firstThread]],
        'the second is the active program, from the first program\'s thread');
    assert.deepEqual(of(second.dispatched, WM_ACTIVATE), [[theirs, 1, mine]]);

    // The first hears of it on its own thread, at its next look at its queue.
    first.dispatched.length = 0;
    first.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    assert.deepEqual(of(first.dispatched, WM_NCACTIVATE), [[mine, 0, 0]]);
    assert.deepEqual(of(first.dispatched, WM_ACTIVATE), [[mine, WA_INACTIVE, theirs]]);
    assert.deepEqual(of(first.dispatched, WM_ACTIVATEAPP), [[mine, 0, secondThread]],
        'it is not the active program, for the second program\'s thread');

    assert.equal(await first.fns.WindowFromPoint.handler([250, 250]), theirs,
        'the other program\'s window over the point');
    first.called.length = 0;
    await first.fns.EnumWindows.handler([0x405000, 7]);
    assert.deepEqual(first.called.map(each=>each.args[0]), [theirs, mine],
        'every program\'s top-level window, topmost first');

    // And back.
    first.dispatched.length = 0;
    await first.fns.SetForegroundWindow.handler([mine]);
    assert.equal(second.fns.GetForegroundWindow.handler(), mine);
    assert.equal(second.fns.GetActiveWindow.handler(), 0);
    assert.deepEqual(of(first.dispatched, WM_ACTIVATEAPP), [[mine, 1, secondThread]]);

    // The second program gives the foreground to the first program's window:
    // the run's at once; the first activates it as it looks at its queue.
    second.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    await second.fns.SetForegroundWindow.handler([theirs]);
    first.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    first.dispatched.length = 0;
    assert.equal(await second.fns.SetForegroundWindow.handler([mine]), 1,
        'another program\'s window can be made the foreground one');
    assert.equal(second.fns.GetForegroundWindow.handler(), mine, 'at once');
    assert.equal(second.fns.GetActiveWindow.handler(), 0);
    await first.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);
    assert.equal(first.fns.GetActiveWindow.handler(), mine, 'and the first activated it');
    assert.deepEqual(of(first.dispatched, WM_ACTIVATEAPP), [[mine, 1, secondThread]],
        'told it came from the second program\'s thread');
    assert.deepEqual(of(first.dispatched, WM_ACTIVATE), [[mine, 1, theirs]]);
});

test('ShowWindow is WM_SHOWWINDOW and a SetWindowPos with the command\'s flags', ()=>{
    // msg.c test_ShowWindow, on a popup the way its window procedure records
    // it: the show message, then WM_WINDOWPOSCHANGING and _CHANGED with what
    // the command asks -- SWP_NOACTIVATE where it does not activate, the
    // flag a check masks out left out here -- and nothing at all for a
    // command that finds the window as it asks. A command that activates has
    // the activation bring the window to the top between the two: a
    // WM_WINDOWPOSCHANGING of its own (WmShowNormal).
    const WS_POPUP = 0x80000000;
    const SW_SHOWNORMAL = 1;
    const SW_SHOWNA = 8;
    const SWP_NOSIZE = 0x1;
    const SWP_NOMOVE = 0x2;
    const SWP_NOACTIVATE = 0x10;
    const SWP_SHOWWINDOW = 0x40;
    const SWP_HIDEWINDOW = 0x80;
    const SWP_NOCLIENTSIZE = 0x800;
    const SWP_NOCLIENTMOVE = 0x1000;
    const RECORDED = new Set([WM_SHOWWINDOW, WM_SIZE, WM_MOVE, WM_WINDOWPOSCHANGING,
        WM_WINDOWPOSCHANGED]);
    /** @type {[number, number][]} */
    const seen = [];
    const context = setup({ heap: true, reply: message=>{
        if (!RECORDED.has(message.message))
        {
            // WM_NCCREATE's TRUE among them: the window is made.
            return 1;
        }
        const positioned = message.message === WM_WINDOWPOSCHANGING
            || message.message === WM_WINDOWPOSCHANGED;
        seen.push([message.message, positioned
            ? context.memory.u32(message.lParam + 24) & ~SWP_NOACTIVATE : message.wParam]);
        return 0;
    } });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory, { style: WS_POPUP, x: 120, y: 120, width: 90,
        height: 90 });
    const placed = SWP_NOSIZE | SWP_NOMOVE;
    const told = placed | SWP_NOCLIENTSIZE | SWP_NOCLIENTMOVE;
    /** @param {number} cmd @param {number} answer @param {[number, number][]} sequence */
    const step = (cmd, answer, sequence)=>{
        seen.length = 0;
        assert.equal(fns.ShowWindow.handler([hwnd, cmd]), answer, `ShowWindow(${cmd})`);
        assert.deepEqual(seen, sequence, `ShowWindow(${cmd})`);
    };
    step(SW_SHOWNORMAL, 0, [[WM_SHOWWINDOW, 1], [WM_WINDOWPOSCHANGING, SWP_SHOWWINDOW | placed],
        [WM_WINDOWPOSCHANGING, placed], [WM_WINDOWPOSCHANGED, SWP_SHOWWINDOW | told]]);
    assert.equal(fns.GetActiveWindow.handler(), hwnd, 'activated inside the SetWindowPos');
    step(SW_SHOWNORMAL, 1, []);
    step(SW_HIDE, 1, [[WM_SHOWWINDOW, 0], [WM_WINDOWPOSCHANGING, SWP_HIDEWINDOW | placed],
        [WM_WINDOWPOSCHANGED, SWP_HIDEWINDOW | told]]);
    assert.equal(fns.GetActiveWindow.handler(), 0, 'hidden, it handed the activation on');
    step(SW_HIDE, 0, []);
    step(SW_SHOW, 0, [[WM_SHOWWINDOW, 1], [WM_WINDOWPOSCHANGING, SWP_SHOWWINDOW | placed],
        [WM_WINDOWPOSCHANGING, placed], [WM_WINDOWPOSCHANGED, SWP_SHOWWINDOW | told]]);
    step(SW_SHOW, 1, []);
    step(SW_HIDE, 1, [[WM_SHOWWINDOW, 0], [WM_WINDOWPOSCHANGING, SWP_HIDEWINDOW | placed],
        [WM_WINDOWPOSCHANGED, SWP_HIDEWINDOW | told]]);
    const before = context.dispatched.length;
    step(SW_SHOWNA, 0, [[WM_SHOWWINDOW, 1], [WM_WINDOWPOSCHANGING, SWP_SHOWWINDOW | placed],
        [WM_WINDOWPOSCHANGED, SWP_SHOWWINDOW | told]]);
    const WM_ACTIVATE = 0x0006;
    assert.equal(context.dispatched.slice(before).filter(entry=>entry.message === WM_ACTIVATE)
        .length, 0, 'SW_SHOWNA activates nothing');
});

test('fErase says the background is still the program\'s to erase', ()=>{
    // MSDN WM_ERASEBKGND: a procedure that answers zero did not erase, and
    // BeginPaint's PAINTSTRUCT says so; one that erased, or a paint asked
    // for without an erase, leaves fErase FALSE.
    const WM_ERASEBKGND = 0x0014;
    const PAINT = 0x11800;
    let answer = 0;
    const { fns, memory, hwnd } = withWindow({ paint: true,
        reply: message=>(message.message === WM_ERASEBKGND ? answer : 1) });
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    /** @param {number} erase  InvalidateRect's bErase */
    const fErase = erase=>{
        fns.ValidateRect.handler([hwnd, 0]);
        fns.InvalidateRect.handler([hwnd, 0, erase]);
        fns.BeginPaint.handler([hwnd, PAINT]);
        const said = memory.u32(PAINT + 4);
        fns.EndPaint.handler([hwnd, PAINT]);
        return said;
    };
    assert.equal(fErase(1), 1, 'answered zero: not erased');
    answer = 1;
    assert.equal(fErase(1), 0, 'erased');
    answer = 0;
    assert.equal(fErase(0), 0, 'no erase asked for');
});

test('GetUpdateRect and GetUpdateRgn with bErase erase what is owed, once, and leave the paint',
    ()=>{
        // msg.c test_paint_messages: with bErase they send what DispatchMessage
        // would before WM_PAINT (WmDispatchPaint), and the area is still to be
        // painted.
        const WM_ERASEBKGND = 0x0014;
        const { fns, hwnd, dispatched } = withWindow({ paint: true });
        fns.ShowWindow.handler([hwnd, SW_SHOW]);
        fns.ValidateRect.handler([hwnd, 0]);
        fns.InvalidateRect.handler([hwnd, 0, 1]);
        const erases = ()=>dispatched.filter(entry=>entry.message === WM_ERASEBKGND).length;
        const before = erases();
        assert.equal(fns.GetUpdateRect.handler([hwnd, 0, 0]), 1);
        assert.equal(erases(), before, 'without bErase, nothing is sent');
        assert.equal(fns.GetUpdateRect.handler([hwnd, 0, 1]), 1, 'still to be painted');
        assert.equal(erases(), before + 1, 'with it, the background is erased');
        assert.equal(fns.GetUpdateRect.handler([hwnd, 0, 1]), 1);
        assert.equal(erases(), before + 1, 'once');
    });

test('RDW_INTERNALPAINT hands out one WM_PAINT with nothing to paint', ()=>{
    // MSDN WM_PAINT: an internal paint is handed out once, whether or not
    // the window calls BeginPaint; RDW_NOINTERNALPAINT takes it back.
    const RDW_INTERNALPAINT = 0x2;
    const RDW_NOINTERNALPAINT = 0x10;
    const { fns, memory, hwnd } = withWindow();
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    fns.ValidateRect.handler([hwnd, 0]);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0);
    fns.RedrawWindow.handler([hwnd, 0, 0, RDW_INTERNALPAINT]);
    assert.equal(fns.GetUpdateRect.handler([hwnd, RECT_BUFFER, 0]), 1, 'something to paint');
    assert.deepEqual([0, 4, 8, 12].map(at=>memory.u32(RECT_BUFFER + at)), [0, 0, 0, 0],
        'and no area of it');
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_PAINT);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0,
        'once, though nobody called BeginPaint');
    fns.RedrawWindow.handler([hwnd, 0, 0, RDW_INTERNALPAINT]);
    fns.RedrawWindow.handler([hwnd, 0, 0, RDW_NOINTERNALPAINT]);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0, 'taken back');
});

test('RDW_ERASENOW erases before RedrawWindow returns and leaves the paint queued', ()=>{
    const RDW_INVALIDATE = 0x1;
    const RDW_ERASE = 0x4;
    const RDW_ERASENOW = 0x200;
    const WM_ERASEBKGND = 0x0014;
    const { fns, memory, hwnd, dispatched } = withWindow({ paint: true });
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    fns.ValidateRect.handler([hwnd, 0]);
    const before = dispatched.length;
    fns.RedrawWindow.handler([hwnd, 0, 0, RDW_INVALIDATE | RDW_ERASE | RDW_ERASENOW]);
    assert.deepEqual(dispatched.slice(before).map(entry=>entry.message), [WM_ERASEBKGND]);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_PAINT, 'the paint still to come');
});

test('WM_NCCALCSIZE places the client area where the procedure says', ()=>{
    // MSDN WM_NCCALCSIZE; msg.c WmCreateOverlappedSeq: asked between
    // WM_NCCREATE and WM_CREATE with wParam FALSE, and by SetWindowPos when
    // the size changes, with wParam TRUE. A procedure that leaves the
    // rectangle as it is makes the whole window its client area, as a
    // skinned window does; DefWindowProc's answer is the style's frame.
    const WS_OVERLAPPEDWINDOW = 0x00cf0000;
    const SWP_NOMOVE = 0x2;
    const SWP_NOZORDER = 0x4;
    const SWP_NOACTIVATE = 0x10;
    let skinned = true;
    const { fns, memory, hwnd, dispatched } = withWindow({ style: WS_OVERLAPPEDWINDOW,
        heap: true, reply: message=>(message.message === WM_NCCALCSIZE && skinned ? 0
            : message.message === WM_NCCALCSIZE ? fns.DefWindowProcA.handler([message.hwnd,
                message.message, message.wParam, message.lParam]) : 1) });
    const order = dispatched.map(entry=>[entry.message, entry.wParam]).slice(0, 4);
    assert.deepEqual(order,
        [[WM_GETMINMAXINFO, 0], [WM_NCCREATE, 0], [WM_NCCALCSIZE, 0], [WM_CREATE, 0]]);
    fns.GetClientRect.handler([hwnd, RECT_BUFFER]);
    assert.deepEqual([8, 12].map(at=>memory.u32(RECT_BUFFER + at)), [300, 200],
        'the whole window is its client area');

    const before = dispatched.length;
    fns.SetWindowPos.handler([hwnd, 0, 0, 0, 400, 250, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE]);
    assert.deepEqual(dispatched.slice(before).filter(entry=>entry.message === WM_NCCALCSIZE)
        .map(entry=>entry.wParam), [1], 'asked again for the new size');
    fns.GetClientRect.handler([hwnd, RECT_BUFFER]);
    assert.deepEqual([8, 12].map(at=>memory.u32(RECT_BUFFER + at)), [400, 250]);

    skinned = false;
    fns.SetWindowPos.handler([hwnd, 0, 0, 0, 300, 200, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE]);
    fns.GetClientRect.handler([hwnd, RECT_BUFFER]);
    assert.ok(memory.u32(RECT_BUFFER + 8) < 300 && memory.u32(RECT_BUFFER + 12) < 200,
        'DefWindowProc\'s answer leaves the frame its style draws');
});

test('SW_SCROLLCHILDREN moves each child in turn, and the scroll answers after they have heard',
    async()=>{
        // msg.c test_scrollwindowex, ScrollWindowExSeq: the child is placed, and
        // DefWindowProc tells it WM_MOVE from WM_WINDOWPOSCHANGED. A child's
        // procedure that answers late -- guest code does -- is waited for: two
        // guest calls started from one host call would run over each other's
        // stack.
        const SW_SCROLLCHILDREN = 0x1;
        const SW_INVALIDATE = 0x2;
        /** @type {(() => void)[]} */
        const late = [];
        const { fns, memory, hwnd, dispatched } = withWindow({ heap: true,
            reply: message=>(message.message === WM_WINDOWPOSCHANGING
                ? new Promise(resolve=>late.push(()=>resolve(0))) : 1) });
        fns.ShowWindow.handler([hwnd, SW_SHOW]);
        late.splice(0).forEach(go=>go());
        await new Promise(resolve=>setImmediate(resolve));
        const child = await createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd,
            x: 10, y: 10, width: 50, height: 50 });
        const before = dispatched.length;
        const answer = fns.ScrollWindowEx.handler([hwnd, 10, 10, 0, 0, 0, 0,
            SW_SCROLLCHILDREN | SW_INVALIDATE]);
        assert.equal(typeof answer?.then, 'function', 'the child is still hearing of its move');
        late.splice(0).forEach(go=>go());
        await answer;
        const toChild = dispatched.slice(before).filter(entry=>entry.hwnd === child)
            .map(entry=>entry.message);
        assert.deepEqual(toChild, [WM_WINDOWPOSCHANGING, WM_WINDOWPOSCHANGED]);
        fns.GetWindowRect.handler([child, RECT_BUFFER]);
        fns.GetWindowRect.handler([hwnd, RECT_BUFFER + 16]);
        assert.ok(memory.u32(RECT_BUFFER) > memory.u32(RECT_BUFFER + 16) + 10,
            'it moved with the scroll');
    });

test('PeekMessage with no MSG to fill fails with ERROR_NOACCESS, and takes the message all'
    + ' the same', ()=>{
    // msg.c test_messages: "PeekMessage(NULL) fails, but still removes the message".
    const ERROR_NOACCESS = 998;
    const { fns, memory, hwnd, queue, errors } = withWindow();
    queue.post({ hwnd, message: WM_USER, wParam: 0, lParam: 0 });
    queue.post({ hwnd, message: WM_USER + 1, wParam: 0, lParam: 0 });
    assert.equal(fns.PeekMessageA.handler([0, 0, 0, 0, PM_REMOVE]), 0);
    assert.equal(errors.at(-1), ERROR_NOACCESS);
    assert.equal(fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 1);
    assert.equal(memory.u32(MSG_BUFFER + MSG.message), WM_USER + 1, 'the first was taken');
});

test('only the thread that made a window may destroy it', ()=>{
    // msg.c test_interthread_messages: DestroyWindow from another thread fails
    // with ERROR_ACCESS_DENIED and leaves the window, which its own thread can
    // still be told to quit through.
    const ERROR_ACCESS_DENIED = 5;
    const caller = { current: { name: 'maker', id: 7 } };
    const { fns, memory, errors } = setup({ caller });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    caller.current = { name: 'other', id: 8 };
    assert.equal(fns.DestroyWindow.handler([hwnd]), 0);
    assert.equal(errors.at(-1), ERROR_ACCESS_DENIED);
    assert.equal(fns.IsWindow.handler([hwnd]), 1, 'still there');
    caller.current = { name: 'maker', id: 7 };
    assert.equal(fns.DestroyWindow.handler([hwnd]), 1, 'its own thread may');
});

test('a window uncovered by its dialog going paints nothing: it and its controls kept their pixels',
    ()=>{
        // Half-Life's menu: a popup that does not clip its children, its
        // buttons drawn by their own WM_PAINT. A dialog shown over all of it
        // and closed -- hidden, then destroyed -- left the menu's background
        // painted and the buttons blank until the pointer passed over them.
        // The dialog is a surface of its own: nothing under it is repainted.
        const WS_POPUP = 0x80000000;
        const RDW_VALIDATE = 0x8;
        const RDW_NOCHILDREN = 0x40;
        const { fns, memory } = setup({ paint: true });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        /** @param {number} parent @param {number} y */
        const button = (parent, y)=>{
            memory.putString(TITLE, 'button');
            return fns.CreateWindowExA.handler([0, CLASS_NAME, TITLE, WS_CHILD | WS_VISIBLE,
                70, y, 156, 26, parent, 0, HINSTANCE, 0]);
        };
        const menu = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
            x: 0, y: 0, width: 640, height: 480 });
        const buttons = [button(menu, 180), button(menu, 212)];
        /** @returns {number[]} */
        const drain = ()=>{
            const painted = [];
            while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) === 1)
            {
                if (memory.u32(MSG_BUFFER + MSG.message) === WM_PAINT)
                {
                    const target = memory.u32(MSG_BUFFER + MSG.hwnd);
                    painted.push(target);
                    fns.RedrawWindow.handler([target, 0, 0, RDW_VALIDATE | RDW_NOCHILDREN]);
                }
            }
            return painted;
        };
        drain();
        memory.putString(TITLE, 'dialog');
        const dialog = fns.CreateWindowExA.handler([0, CLASS_NAME, TITLE,
            WS_POPUP | WS_VISIBLE, 0, 0, 640, 480, menu, 0, HINSTANCE, 0]);
        fns.EnableWindow.handler([menu, 0]);
        drain();
        fns.EnableWindow.handler([menu, 1]);
        fns.ShowWindow.handler([dialog, SW_HIDE]);
        fns.DestroyWindow.handler([dialog]);
        assert.deepEqual(drain(), [], 'nothing to paint');
        assert.equal(buttons.length, 2);
    });

test('a dialog hidden over a window that does not clip its children erases nothing under it',
    ()=>{
    // Half-Life's menu: its buttons paint from WM_ERASEBKGND. A dialog
    // ended over it had every button erased -- painted -- inside EndDialog's
    // hide, then the menu's own WM_PAINT, later, painted its background over
    // them all. The dialog is a surface of its own: the menu and its buttons
    // kept their pixels under it, and nothing is erased or painted.
        const WS_POPUP = 0x80000000;
        const WM_ERASEBKGND = 0x0014;
        const RDW_VALIDATE = 0x8;
        const RDW_NOCHILDREN = 0x40;
        const { fns, memory, dispatched } = setup({ paint: true });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const menu = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE,
            x: 0, y: 0, width: 640, height: 480 });
        memory.putString(TITLE, 'button');
        const button = fns.CreateWindowExA.handler([0, CLASS_NAME, TITLE, WS_CHILD | WS_VISIBLE,
            70, 180, 156, 26, menu, 0, HINSTANCE, 0]);
        /** @returns {number[]} */
        const drain = ()=>{
            const painted = [];
            while (fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) === 1)
            {
                if (memory.u32(MSG_BUFFER + MSG.message) === WM_PAINT)
                {
                    const target = memory.u32(MSG_BUFFER + MSG.hwnd);
                    painted.push(target);
                    fns.RedrawWindow.handler([target, 0, 0, RDW_VALIDATE | RDW_NOCHILDREN]);
                }
            }
            return painted;
        };
        drain();
        memory.putString(TITLE, 'dialog');
        const dialog = fns.CreateWindowExA.handler([0, CLASS_NAME, TITLE,
            WS_POPUP | WS_VISIBLE, 0, 0, 640, 480, menu, 0, HINSTANCE, 0]);
        drain();
        dispatched.length = 0;
        fns.ShowWindow.handler([dialog, SW_HIDE]);
        /** @param {number} hwnd */
        const erased = hwnd=>dispatched.filter(message=>message.hwnd === hwnd
        && message.message === WM_ERASEBKGND).length;
        assert.equal(erased(menu), 0, 'the menu not erased');
        assert.equal(erased(button), 0, 'nor its button');
        assert.deepEqual(drain(), [], 'nor painted');
    });

test('a caption that does not fit ends in an ellipsis, as Windows draws it', ()=>{
    // An installer's progress box titled wider than itself showed its title
    // cut mid-letter at the close box; Windows shows the start and "...".
    const width = (/** @type {string} */ text)=>text.length * 6;
    assert.equal(endEllipsis('Short', 60, width), 'Short');
    assert.equal(endEllipsis('InstallShield Wizard', 100, width), 'InstallShield...');
    assert.equal(endEllipsis('InstallShield Wizard', 12, width), '..');
    assert.equal(endEllipsis('InstallShield Wizard', 0, width), '');
});

test('a window painted while hidden is erased when it is shown, before ShowWindow returns', ()=>{
    // An InstallShield wizard page: made hidden, its skin painted through
    // InvalidateRect and UpdateWindow while it is still hidden -- which
    // reaches nothing -- then shown before a long copy that never pumps.
    // ShowWindow's WM_ERASEBKGND is all the page gets until the copy is over.
    const WM_ERASEBKGND = 0x0014;
    const RDW_VALIDATE = 0x8;
    const { fns, hwnd, dispatched } = withWindow({ paint: true, reply: ()=>1 });
    fns.InvalidateRect.handler([hwnd, 0, 0]);
    fns.UpdateWindow.handler([hwnd]);
    fns.RedrawWindow.handler([hwnd, 0, 0, RDW_VALIDATE]);
    dispatched.length = 0;
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    assert.deepEqual(dispatched.filter(entry=>[WM_NCPAINT, WM_ERASEBKGND].includes(entry.message))
        .map(entry=>entry.message), [WM_NCPAINT, WM_ERASEBKGND]);
});

test('a window made the foreground one and destroyed hands the run\'s foreground and focus back',
    async()=>{
        // A game's loader: its window takes the focus, then a maximised popup is
        // made, brought to the foreground and destroyed at once. Windows makes
        // the window before it active again, and the run's keyboard goes there;
        // a run whose foreground and focus went with the popup sent no key to
        // anybody.
        const directory = testDirectory();
        const { memory, fns } = setup({ directory });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const WS_POPUP = 0x80000000 | 0;
        const WS_MAXIMIZE = 0x01000000;
        const main = createWindow(fns, memory, { style: WS_POPUP });
        await fns.ShowWindow.handler([main, 1]);
        await fns.SetFocus.handler([main]);
        assert.equal(directory.focus(), main);
        const flash = createWindow(fns, memory, { style: WS_POPUP | WS_VISIBLE | WS_MAXIMIZE });
        await fns.ShowWindow.handler([flash, 3]);
        assert.equal(await fns.SetForegroundWindow.handler([flash]), 1);
        await fns.SetActiveWindow.handler([flash]);
        assert.equal(directory.foreground(), flash, 'the popup came to the foreground');
        await fns.DestroyWindow.handler([flash]);
        assert.equal(fns.GetActiveWindow.handler(), main, 'the window before it is active');
        assert.equal(directory.foreground(), main, 'and the run\'s foreground');
        assert.equal(directory.focus(), main, 'and has the focus');
    });

test('SetFocus of a child of the desktop is refused after the CBT hook hears it', ()=>{
    // msg.c test_SetFocus, WmSetFocus_3: HCBT_SETFOCUS and nothing else, the
    // call answering NULL with ERROR_INVALID_PARAMETER (Vista and later).
    const { memory, fns, called, errors } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const parent = createWindow(fns, memory, { style: WS_VISIBLE });
    const child = createWindow(fns, memory, { style: WS_CHILD, parent });
    fns.SetParent.handler([child, fns.GetDesktopWindow.handler()]);
    fns.SetWindowsHookExA.handler([WH_CBT, HOOK_PROC, HINSTANCE, 0]);
    called.length = 0;

    assert.equal(fns.SetFocus.handler([child]), 0);
    assert.deepEqual(called.map(call=>call.args[0]), [HCBT_SETFOCUS]);
    assert.equal(errors.at(-1), 87);
    assert.equal(fns.GetFocus.handler(), parent, 'the focus stays');
});

test('activation brings a window with children that is already on top to the top unchanged',
    ()=>{
    // msg.c WmSetFocus_1: the parent of the child given the focus hears
    // WM_WINDOWPOSCHANGING and, nothing having moved, no
    // WM_WINDOWPOSCHANGED. Its children follow it in the stacking and do not
    // make it any less the top window.
        const WM_SETFOCUS = 0x0007;
        const { fns, memory, dispatched } = setup({ heap: true });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        createWindow(fns, memory, { style: WS_VISIBLE });
        const parent = createWindow(fns, memory, { style: 0x00cf0000 });
        const child = createWindow(fns, memory, { style: WS_CHILD, parent });
        fns.SetFocus.handler([0]);
        const before = dispatched.length;
        fns.SetFocus.handler([child]);
        const seen = dispatched.slice(before).map(m=>[m.hwnd, m.message]);
        assert.ok(seen.some(([hwnd, message])=>hwnd === parent
            && message === WM_WINDOWPOSCHANGING));
        assert.ok(!seen.some(([, message])=>message === WM_WINDOWPOSCHANGED));
        assert.ok(seen.some(([hwnd, message])=>hwnd === child && message === WM_SETFOCUS));
    });

test('a procedure read through the other encoding is a handle, which sets and calls it as '
    + 'what it reads', ()=>{
    // class.c test_wndproc_handles, win.c test_set_window_long: a window
    // whose procedure reads ANSI answers GetWindowLongW with a handle -- its
    // high word 0xffff -- and its address to GetWindowLongA; set back through
    // either form, the handle restores the procedure and its encoding;
    // CallWindowProcW through it hands the procedure ANSI text; and NULL
    // keeps the procedure, switching only the encoding.
    const OTHER = 0x402000;
    const { fns, memory, dispatched } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    const wide = fns.GetWindowLongW.handler([hwnd, GWL_WNDPROC]);
    assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_WNDPROC]), WNDPROC);
    assert.equal(wide >>> 16, 0xffff, 'the wide read is a handle');
    assert.equal(fns.GetWindowLongW.handler([hwnd, GWL_WNDPROC]), wide, 'the same one each time');

    assert.equal(fns.SetWindowLongW.handler([hwnd, GWL_WNDPROC, OTHER]), wide);
    assert.equal(fns.IsWindowUnicode.handler([hwnd]), 1);
    assert.equal(fns.GetWindowLongW.handler([hwnd, GWL_WNDPROC]), OTHER);
    assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_WNDPROC]) >>> 16, 0xffff);

    fns.SetWindowLongW.handler([hwnd, GWL_WNDPROC, wide]);
    assert.equal(fns.IsWindowUnicode.handler([hwnd]), 0, 'the handle sets an ANSI procedure');
    assert.equal(fns.GetWindowLongA.handler([hwnd, GWL_WNDPROC]), WNDPROC);

    putWide(memory, TITLE, 'caption');
    dispatched.length = 0;
    fns.CallWindowProcW.handler([wide, hwnd, WM_SETTEXT, 0, TITLE]);
    const told = dispatched.at(-1);
    assert.equal(told.wndProc, WNDPROC);
    assert.equal(memory.readCString(told.lParam, 32), 'caption', 'converted to ANSI');
    dispatched.length = 0;
    fns.CallWindowProcW.handler([WNDPROC, hwnd, WM_SETTEXT, 0, TITLE]);
    assert.equal(dispatched.at(-1).lParam, TITLE, 'an address is called as the call reads');

    assert.equal(fns.SetWindowLongW.handler([hwnd, GWL_WNDPROC, 0]), wide);
    assert.equal(fns.IsWindowUnicode.handler([hwnd]), 1, 'NULL switches the encoding');
    assert.equal(fns.GetWindowLongW.handler([hwnd, GWL_WNDPROC]), wide,
        'and keeps the procedure, which still reads ANSI');
});

test('SetClassLongW of the procedure makes the class\'s next windows wide, not those it has',
    ()=>{
    // win.c test_IsWindowUnicode: a class procedure set through one form
    // decides the encoding of windows made after; a window made before keeps
    // its own.
        const GCL_WNDPROC = -24;
        const { fns, memory } = setup({ heap: true });
        putClass(memory);
        fns.RegisterClassA.handler([CLASS_STRUCT]);
        const before = createWindow(fns, memory);
        fns.SetClassLongW.handler([before, GCL_WNDPROC, WNDPROC]);
        assert.equal(fns.IsWindowUnicode.handler([before]), 0);
        assert.equal(fns.GetClassLongW.handler([before, GCL_WNDPROC]), WNDPROC);
        assert.equal(fns.GetClassLongA.handler([before, GCL_WNDPROC]) >>> 16, 0xffff);
        const after = createWindow(fns, memory);
        assert.equal(fns.IsWindowUnicode.handler([after]), 1);
    });

test('once the procedure handles run out, a procedure is read as its address', ()=>{
    // win.c test_winproc_limit: setting ever new ANSI procedures and reading
    // them wide runs out of handles before 0xffff of them.
    const { fns, memory } = setup();
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory);
    let proc = 2;
    for (; proc < 0xffff; proc++)
    {
        fns.SetWindowLongA.handler([hwnd, GWL_WNDPROC, proc]);
        if (fns.GetWindowLongW.handler([hwnd, GWL_WNDPROC]) === proc)
        {
            break;
        }
    }
    assert.notEqual(proc, 0xffff);
});

test('the window long and word calls on a handle that is no window fail with its error', ()=>{
    // Wine's shlwapi test_SHSetWindowBits reads it back through GetWindowLong.
    const { fns, errors, hwnd } = withWindow();
    const calls = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
        /** @type {unknown} */ (fns));
    for (const [name, args] of /** @type {[string, number[]][]} */ ([
        ['GetWindowLongA', [0, GWL_STYLE]], ['GetWindowLongW', [0xdead, GWL_STYLE]],
        ['SetWindowLongA', [0, GWL_STYLE, 1]], ['SetWindowLongW', [0, GWL_STYLE, 1]],
        ['GetWindowWord', [0, 0]], ['SetWindowWord', [0, 0, 1]]]))
    {
        errors.length = 0;
        assert.equal(calls[name].handler(args), 0, name);
        assert.deepEqual(errors, [1400], `${name}: ERROR_INVALID_WINDOW_HANDLE`);
    }
    errors.length = 0;
    fns.GetWindowLongA.handler([hwnd, GWL_STYLE]);
    assert.deepEqual(errors, [], 'a window there sets nothing');
});

test('the activation going to another thread\'s window tells each thread\'s top-level windows'
    + ' WM_ACTIVATEAPP, naming the other thread (ddraw test_coop_level_activateapp)', ()=>{
    const WM_ACTIVATEAPP = 0x001c;
    const maker = { id: 1, name: 'maker' };
    const another = { id: 2, name: 'another' };
    const caller = { current: /** @type {unknown} */ (maker) };
    const { fns, memory, dispatched } = setup({ caller });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const mine = createWindow(fns, memory, { style: WS_VISIBLE });
    const hidden = createWindow(fns, memory);
    caller.current = another;
    const theirs = createWindow(fns, memory, { style: WS_VISIBLE });
    caller.current = maker;
    fns.SetForegroundWindow.handler([mine]);
    dispatched.length = 0;

    fns.SetForegroundWindow.handler([theirs]);
    const told = dispatched.filter(entry=>entry.message === WM_ACTIVATEAPP)
        .map(({ hwnd, wParam, lParam })=>[hwnd, wParam, lParam]);
    assert.deepEqual(told.filter(([hwnd])=>hwnd !== theirs).sort((a, b)=>a[0] - b[0]),
        [[mine, 0, another.id], [hidden, 0, another.id]].sort((a, b)=>a[0] - b[0]),
        'each of the losing thread\'s windows hears it, the gaining thread named');
    assert.ok(told.every(([hwnd, wParam, lParam])=>hwnd !== theirs
        || (wParam === 1 && lParam === maker.id)));
});

test('a top-level window minimised with the focus in it lets it go before it moves'
    + ' (ddraw test_coop_level_mode_set)', async()=>{
    const WM_KILLFOCUS = 0x0008;
    const SW_MINIMIZE = 6;
    const { fns, memory, dispatched } = setup({ heap: true });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = await createWindow(fns, memory, { style: WS_VISIBLE });
    await fns.SetForegroundWindow.handler([hwnd]);
    assert.equal(fns.GetFocus.handler(), hwnd);
    dispatched.length = 0;
    await fns.ShowWindow.handler([hwnd, SW_MINIMIZE]);
    const order = dispatched.filter(({ message })=>message === WM_KILLFOCUS
        || message === WM_WINDOWPOSCHANGING).map(({ message })=>message);
    assert.deepEqual(order.slice(0, 2), [WM_KILLFOCUS, WM_WINDOWPOSCHANGING]);
    assert.equal(fns.GetFocus.handler(), 0);
});

test('a window goes inside another process\'s window, and both ask the tree across them', ()=>{
    // opengl32's test_other_process_parent: a program reparents its window
    // into a child another process made, and back out.
    const GA_PARENT = 1;
    const GA_ROOT = 2;
    const directory = testDirectory();
    const first = setup({ directory, processId: 0x100,
        caller: { current: { name: 'main', id: 0x104 } } });
    const second = setup({ directory, processId: 0x200,
        caller: { current: { name: 'other', id: 0x204 } } });
    for (const each of [first, second])
    {
        putClass(each.memory);
        each.fns.RegisterClassA.handler([CLASS_STRUCT]);
    }
    const toplevel = createWindow(first.fns, first.memory);
    const child = createWindow(first.fns, first.memory, { style: WS_CHILD, parent: toplevel });
    const mine = createWindow(second.fns, second.memory);
    const desktop = second.fns.GetDesktopWindow.handler();
    second.fns.SetWindowLongA.handler([mine, -16, WS_CHILD | WS_VISIBLE]);
    assert.equal(second.fns.SetParent.handler([mine, child]), desktop);
    assert.equal(second.fns.GetParent.handler([mine]), child);
    assert.equal(second.fns.GetAncestor.handler([mine, GA_PARENT]), child);
    assert.equal(second.fns.GetAncestor.handler([mine, GA_ROOT]), toplevel,
        'the root is found through the other process\'s windows');
    assert.equal(second.fns.GetParent.handler([child]), toplevel,
        'another process\'s window, as it describes itself');
    assert.equal(second.fns.GetAncestor.handler([child, GA_ROOT]), toplevel);
    // Nor can another process's window go inside one inside it.
    assert.equal(first.fns.SetParent.handler([child, mine]), 0);
    assert.equal(second.fns.SetParent.handler([mine, 0]), child);
    assert.equal(second.fns.GetAncestor.handler([mine, GA_ROOT]), mine);
});

test('a mode change does not wait for ever on a window whose thread takes no messages', async()=>{
    // The system's WM_DISPLAYCHANGE broadcast waits two seconds for each
    // window, as a send with SMTO_ABORTIFHUNG: a COM server's apartment
    // window, its thread blocked outside any message loop, held a full-screen
    // device's creation for good.
    const main = { id: 1, name: 'main', state: 'running' };
    const worker = { id: 2, name: 'thread-2', state: 'running' };
    const caller = { current: /** @type {unknown} */ (worker) };
    let clock = 0;
    const { fns, memory, tick } = setup({ caller, now: ()=>clock });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    createWindow(fns, memory);
    // A thread that has looked at its queue takes what is sent to it there.
    fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]);

    caller.current = main;
    memory.putU32s(TEXT_BUFFER, new Array(40).fill(0));
    memory.putU32s(TEXT_BUFFER + DEVMODEA.dmFields, [DM_PELSWIDTH | DM_PELSHEIGHT]);
    memory.putU32s(TEXT_BUFFER + DEVMODEA.dmPelsWidth, [800, 600]);
    const answer = fns.ChangeDisplaySettingsA.handler([TEXT_BUFFER, 0]);
    assert.ok(answer instanceof Promise, 'the worker\'s window is waited for');
    let done = false;
    answer.then(()=>{
        done = true;
    });
    await tick();
    clock = 1999;
    await tick();
    assert.equal(done, false, 'for two seconds');
    clock = 2000;
    await tick();
    await tick();
    assert.equal(await answer, 0, 'DISP_CHANGE_SUCCESSFUL, then');
});

test('CallMsgFilter shows the message to the thread\'s WH_MSGFILTER hooks; nonzero takes it', ()=>{
    /** @type {number[][]} */
    const heard = [];
    let answer = 0;
    const { fns } = setup({ hookReply: (entry, args)=>{
        heard.push([entry, ...args]);
        return answer;
    } });
    const WH_MSGFILTER = -1;
    assert.equal(fns.CallMsgFilterA.handler([MSG_BUFFER, 0]), 0, 'no hook: not taken');
    assert.notEqual(fns.SetWindowsHookExA.handler([WH_MSGFILTER, HOOK_PROC, HINSTANCE, 0]), 0);
    assert.equal(fns.CallMsgFilterA.handler([MSG_BUFFER, 2]), 0);
    assert.deepEqual(heard, [[HOOK_PROC, 2, 0, MSG_BUFFER]], 'code, 0 and the MSG');
    answer = 1;
    assert.equal(fns.CallMsgFilterW.handler([MSG_BUFFER, 0]), 1, 'a hook took it');
});

test('a window disabled while it has the focus leaves the focus nowhere', ()=>{
    const { fns, hwnd, memory } = withWindow();
    const child = createWindow(fns, memory, { style: WS_CHILD | WS_VISIBLE, parent: hwnd });
    fns.SetFocus.handler([child]);
    assert.equal(fns.GetFocus.handler(), child);
    fns.EnableWindow.handler([child, 0]);
    assert.equal(fns.GetFocus.handler(), 0, 'Wine\'s dialog.c test_DisabledDialogTest');
    fns.EnableWindow.handler([child, 1]);
    assert.equal(fns.GetFocus.handler(), 0, 'and enabling gives nothing back');
});

test('the system classes carry the styles Windows registers them with', ()=>{
    // Wine's class test, test_styles: GetClassInfo of each built-in class,
    // and the atom-named ones a program can ask about by name.
    const { memory, fns } = setup();
    /** @param {string} name */
    const styleOf = name=>{
        memory.putString(CLASS_NAME, name);
        assert.notEqual(fns.GetClassInfoA.handler([0, CLASS_NAME, TEXT_BUFFER]), 0, name);
        return memory.u32(TEXT_BUFFER);
    };
    assert.equal(styleOf('Button'), 0x8b, 'CS_PARENTDC | CS_DBLCLKS | CS_HREDRAW | CS_VREDRAW');
    assert.equal(styleOf('Edit'), 0x88, 'CS_PARENTDC | CS_DBLCLKS');
    assert.equal(styleOf('ComboLBox'), 0x808, 'CS_SAVEBITS | CS_DBLCLKS');
    assert.equal(styleOf('MDIClient'), 0);
    assert.equal(styleOf('#32768'), 0x20808, 'the menu: CS_DROPSHADOW | CS_SAVEBITS | CS_DBLCLKS');
    assert.equal(styleOf('#32769'), 0x8, 'the desktop');
    assert.equal(styleOf('#32770'), 0x808, 'the dialog');
    assert.equal(styleOf('#32772'), 0, 'the icon title');
});

test('a built-in procedure has an ANSI and a wide entry, each run in its own encoding', ()=>{
    // Wine's class test, test_builtinproc: a procedure GetWindowLongPtrA and
    // W answer is called directly by either CallWindowProc, so each entry
    // writes its own encoding whichever call named it.
    let stubs = 0x7f000000;
    const { memory, fns } = setup({ registerProcedure: ()=>(stubs += 16), heap: true });
    const GWLP_WNDPROC = -4;
    /** @param {number} address */
    const isHandle = address=>((address >>> 0) & 0xffff0000) >>> 0 === 0xffff0000;
    const wide = [0x4d, 0, 0x61, 0, 0x69, 0, 0x6e, 0, 0, 0];
    const ansi = [0x4d, 0x61, 0x69, 0x6e, 0];
    /** @param {number} length */
    const text = length=>[...memory.readMemory(TEXT_BUFFER, length)];

    memory.putString(CLASS_NAME, 'Button');
    const button = createWindow(fns, memory, { className: CLASS_NAME });
    const procA = fns.GetWindowLongA.handler([button, GWLP_WNDPROC]);
    const procW = fns.GetWindowLongW.handler([button, GWLP_WNDPROC]);
    assert.notEqual(procA, procW, 'two entries');
    assert.ok(!isHandle(procA) && !isHandle(procW), 'neither a handle');
    memory.fill(TEXT_BUFFER, 16);
    fns.CallWindowProcA.handler([procW, button, WM_GETTEXT, 120, TEXT_BUFFER]);
    assert.deepEqual(text(10), wide, 'the wide entry writes wide text to an ANSI call');
    memory.fill(TEXT_BUFFER, 16);
    fns.CallWindowProcW.handler([procA, button, WM_GETTEXT, 120, TEXT_BUFFER]);
    assert.deepEqual(text(5), ansi, 'the ANSI entry writes ANSI text to a wide call');

    // An edit keeps its window's encoding: the other call's read is a handle.
    memory.putString(CLASS_NAME, 'Edit');
    const edit = createWindow(fns, memory, { className: CLASS_NAME });
    assert.ok(!isHandle(fns.GetWindowLongA.handler([edit, GWLP_WNDPROC])));
    const handle = fns.GetWindowLongW.handler([edit, GWLP_WNDPROC]);
    assert.ok(isHandle(handle), 'an ANSI edit read through GetWindowLongW');
    memory.fill(TEXT_BUFFER, 16);
    fns.CallWindowProcA.handler([handle, edit, WM_GETTEXT, 120, TEXT_BUFFER]);
    assert.deepEqual(text(5), ansi);
    assert.ok(!isHandle(fns.GetClassLongW.handler([edit, -24])),
        'its class answers the entry itself');
});

test('another thread disabling a window leaves its focus where it was', ()=>{
    // The focus is the input state's: a thread not sharing it does not take
    // it away (Wine's win.c test_enablewindow, enablewindow_thread).
    const maker = { id: 1, name: 'maker' };
    const another = { id: 2, name: 'another' };
    const caller = { current: /** @type {unknown} */ (maker) };
    const { fns, memory } = setup({ caller });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    fns.SetFocus.handler([hwnd]);
    assert.equal(fns.GetFocus.handler(), hwnd);
    caller.current = another;
    fns.EnableWindow.handler([hwnd, 0]);
    caller.current = maker;
    assert.equal(fns.GetFocus.handler(), hwnd);
});

test('a 64-bit process\'s low-level hook structures hold dwExtraInfo on an eight-byte boundary',
    ()=>{
        // winuser.h under _WIN64: MSLLHOOKSTRUCT is 32 bytes with dwExtraInfo at
        // 24, KBDLLHOOKSTRUCT 24 bytes with it at 16; a 32-bit process's are 24
        // and 20 bytes, the fields one after another.
        const mouse = new Uint8Array(new Uint32Array(
            [10, 20, 0x780000, 1, 99, 0xfeed, 0xbeef]).buffer);
        const keys = new Uint8Array(new Uint32Array([0x41, 0x1e, 0x10, 99, 0xfeed, 0xbeef]).buffer);
        /** @param {Uint8Array} bytes */
        const dwords = bytes=>[...new Uint32Array(bytes.slice().buffer)];
        assert.deepEqual(dwords(lowLevelLayout(14, mouse, true)),
            [10, 20, 0x780000, 1, 99, 0, 0xfeed, 0xbeef]);
        assert.deepEqual(dwords(lowLevelLayout(13, keys, true)),
            [0x41, 0x1e, 0x10, 99, 0xfeed, 0xbeef]);
        assert.deepEqual(dwords(lowLevelLayout(14, mouse, false)),
            [10, 20, 0x780000, 1, 99, 0xfeed]);
        assert.deepEqual(dwords(lowLevelLayout(13, keys, false)), [0x41, 0x1e, 0x10, 99, 0xfeed]);
    });

test('SetWindowPlacement keeps the normal place and shows the window as its showCmd says', ()=>{
    // Windows places a window that is neither minimised nor maximised at the
    // normal rectangle, keeps it as where a minimised one is restored to, and
    // then shows the window with showCmd (Wine's WINPOS_SetPlacement): a game
    // that took WS_VISIBLE out of its style and set a placement saying
    // SW_SHOWNORMAL was left hidden, and its film unseen.
    const SW_SHOWNORMAL = 1;
    const SW_SHOWMINIMIZED = 2;
    const PLACEMENT = 0x11200;
    const { fns, memory, hwnd } = withWindow({ heap: true, style: 0x00cf0000 });
    fns.ShowWindow.handler([hwnd, SW_SHOW]);
    const style = fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) >>> 0;
    fns.SetWindowLongA.handler([hwnd, GWL_STYLE, (style & ~WS_VISIBLE) >>> 0]);
    assert.equal(fns.IsWindowVisible.handler([hwnd]), 0);
    const place = (/** @type {number} */ show, /** @type {number[]} */ rect)=>{
        memory.putU32s(PLACEMENT, [44, 0, show, 0, 0, 0, 0, ...rect]);
        return fns.SetWindowPlacement.handler([hwnd, PLACEMENT]);
    };
    /** @returns {number[]} */
    const rect = ()=>{
        fns.GetWindowRect.handler([hwnd, RECT_BUFFER]);
        return [0, 4, 8, 12].map(at=>memory.u32(RECT_BUFFER + at) | 0);
    };
    assert.equal(place(SW_SHOWNORMAL, [30, 40, 330, 240]), 1);
    assert.equal(fns.IsWindowVisible.handler([hwnd]), 1, 'shown, as SW_SHOWNORMAL says');
    assert.deepEqual(rect(), [30, 40, 330, 240], 'at the normal place');

    place(SW_SHOWMINIMIZED, [50, 60, 350, 260]);
    assert.equal(fns.IsIconic.handler([hwnd]), 1, 'minimised, as SW_SHOWMINIMIZED says');
    place(SW_SHOWMINIMIZED, [70, 80, 370, 280]);
    place(SW_SHOWNORMAL, [70, 80, 370, 280]);
    assert.equal(fns.IsIconic.handler([hwnd]), 0);
    assert.deepEqual(rect(), [70, 80, 370, 280], 'restored to the normal place it was given');
});

test('a 64-bit class whose name lies past 4 GiB is read where it lies, not at its low dword', ()=>{
    // RegisterClass told an integral atom from a name by the pointer's low dword alone, and read
    // the name there: a class named from an image past 4 GiB took whatever text its low-dword
    // alias held. A pointer is an atom only when all of it is below 0x10000 (IS_INTRESOURCE).
    /** @type {number[]} */
    const asked = [];
    const context = setup({ pointerSize: 8, readAt: asked });
    const { memory } = context;
    const fns = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        /** @type {unknown} */ (context.fns));
    const HIGH = 2 ** 32;
    memory.putString(CLASS_NAME, 'MainWnd');
    memory.putU32s(CLASS_STRUCT, [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0x11, 0, 0x22, 0,
        0x33, 0, 0, 0, CLASS_NAME, 1]);
    assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
    assert.deepEqual(asked, [HIGH + CLASS_NAME]);
});

test('a 64-bit window made by a class name past 4 GiB reads that name where it lies', async()=>{
    // An apartment's window is made by a name in memory the process holds past 4 GiB: read at its
    // low dword, the class name is another's text, or nothing.
    /** @type {number[]} */
    const asked = [];
    const context = setup({ pointerSize: 8, readAt: asked });
    const { memory } = context;
    const fns = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        /** @type {unknown} */ (context.fns));
    const HIGH = 2 ** 32;
    memory.putString(CLASS_NAME, 'MainWnd');
    memory.putU32s(CLASS_STRUCT, [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0x11, 0, 0x22, 0,
        0x33, 0, 0, 0, CLASS_NAME, 0]);
    assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
    asked.length = 0;
    const hwnd = await createWindow(fns, memory, { className: HIGH + CLASS_NAME });
    assert.notEqual(hwnd, 0);
    assert.ok(asked.includes(HIGH + CLASS_NAME), `read at ${asked.map(a=>a.toString(16))}`);
    assert.ok(!asked.includes(CLASS_NAME), 'not at its low dword');
});

test('the run is told of a window only when a field of it changed', async()=>{
    const directory = testDirectory();
    /** @type {any[]} */
    const told = [];
    const publish = directory.publish;
    directory.publish = state=>{
        told.push(state);
        publish(state);
    };
    const { fns, memory } = setup({ directory });
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = await createWindow(fns, memory, { style: WS_VISIBLE });
    fns.MoveWindow.handler([hwnd, 5, 6, 70, 80, 0]);
    await Promise.resolve();
    const before = told.length;
    assert.deepEqual(told.at(-1).rect, { left: 5, top: 6, right: 75, bottom: 86 });
    fns.MoveWindow.handler([hwnd, 5, 6, 70, 80, 0]);
    await Promise.resolve();
    assert.equal(told.length, before, 'the same place crosses nothing');
    fns.MoveWindow.handler([hwnd, 5, 6, 71, 80, 0]);
    await Promise.resolve();
    assert.equal(told.length, before + 1, 'one unit wider crosses once');
    assert.equal(told.at(-1).rect.right, 76);
});

test('a thread ending loses its message wait even while the queue stays alive', ()=>{
    /** @type {((thread: any) => void)[]} */
    const ended = [];
    const caller = { current: { id: 0x104, name: 'main' } };
    let wakes = 0;
    const { fns, handles, memory, queue } = setup({
        caller,
        waitForObjects: ()=>/** @type {any} */ (WAIT_TIMEOUT),
        waitForObjectsOrInput: ()=>PARKED,
        onThreadEnd: listener=>ended.push(listener),
        inputArrived: ()=>wakes++,
    });
    memory.putU32s(0x11800, [handles.open('process', {})]);
    assert.equal(fns.MsgWaitForMultipleObjects.handler([1, 0x11800, 0, 5000, QS_SENDMESSAGE]),
        PARKED);
    queue.sent(0x104);
    assert.equal(wakes, 1);
    ended.forEach(listener=>listener(caller.current));
    queue.sent(0x104);
    assert.equal(wakes, 1, 'a stale mask would signal the dead thread');
});

test('64-bit MDI uses the same creation layouts for a request, a client and its child',
    async()=>{
        const { fns, memory, dispatched } = setup({ heap: true, pointerSize: 8 });
        memory.putString(CLASS_NAME, 'MainWnd');
        memory.putU32s(CLASS_STRUCT, [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0x11, 0, 0x22, 0,
            0x33, 0, 0, 0, CLASS_NAME, 0]);
        assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
        const frame = await createWindow(fns, memory);
        const name = 0x10400;
        const config = 0x10500;
        const request = 0x10600;
        memory.putString(name, 'mdiclient');
        memory.putU32s(config, [0, 0, 0xf100, 0]);
        const client = await fns.CreateWindowExA.handler([0x200, name, 0, WS_CHILD | WS_VISIBLE,
            0, 0, 200, 160, frame, 0xe900, HINSTANCE, config]);
        assert.notEqual(client, 0);
        memory.putU32s(request, [CLASS_NAME, 0, TITLE, 0, HINSTANCE, 0, 1, 2, 80, 60, 0, 0,
            0x1234, 2]);
        const child = await fns.SendMessageA.handler([client, 0x220, 0, request]);
        assert.notEqual(child, 0);
        assert.equal(fns.GetDlgCtrlID.handler([child]), 0xf100);
        const create = dispatched.find(m=>m.hwnd === child && m.message === 0x0001);
        assert.ok(create);
        const guest = memory.guest;
        const asked = guest.ptr(create.lParam);
        assert.equal(guest.ptr(asked), CLASS_NAME);
        assert.equal(guest.ptr(asked + 8), TITLE);
        assert.equal(guest.ptr(asked + 16), HINSTANCE);
        assert.equal(guest.u32(asked + 32), 80);
        assert.equal(guest.u64(asked + 48), 0x200001234n);
    });

test('a 64-bit program\'s WPARAM and LPARAM reach its procedure whole, by every way there',
    async()=>{
        const [W, L] = [0x7ff8123456789abdn, 0x90000001n];
        const { fns, memory, dispatched, queue } = setup({ heap: true, pointerSize: 8 });
        memory.putString(CLASS_NAME, 'MainWnd');
        memory.putU32s(CLASS_STRUCT, [0x0003, 0, WNDPROC, 0, 0, 0, HINSTANCE, 0, 0x11, 0, 0x22, 0,
            0x33, 0, 0, 0, CLASS_NAME, 0]);
        assert.notEqual(fns.RegisterClassA.handler([CLASS_STRUCT]), 0);
        const hwnd = await createWindow(fns, memory);
        const [WM_APP, HWND_BROADCAST, WS_POPUP] = [0x8000, 0xffff, 0x80000000];
        /** @type {Record<string, any>} */
        const table = fns;
        const call = (/** @type {string} */ name, /** @type {(number | bigint)[]} */ values)=>
            longCall(table[name], values);
        await call('SendMessageA', [hwnd, WM_APP, W, L]);
        assert.deepEqual(paramsOf(dispatched.at(-1)), [W, L]);
        for (const to of [hwnd, HWND_BROADCAST])
        {
            await call('PostMessageW', [to, WM_APP + 1, W, L]);
            const posted = queue.peek({ hwnd: null, first: WM_APP + 1,
                last: WM_APP + 1, remove: true });
            assert.deepEqual(paramsOf(/** @type {any} */ (posted)), [W, L], `posted to ${to}`);
        }
        // A dialog of no control: its parameter in WM_INITDIALOG and in its CREATESTRUCT.
        const template = 0x10700;
        memory.putU32s(template, [WS_POPUP, 0, 0, 0x100010, 0, 0]);
        dispatched.length = 0;
        const dialog = Number(await call('CreateDialogIndirectParamA',
            [HINSTANCE, template, 0, WNDPROC, W]));
        assert.notEqual(dialog, 0);
        const told = dispatched.find(each=>each.message === 0x0110);
        assert.equal(paramsOf(told)[1], W, 'WM_INITDIALOG');
        const child = await createWindow(fns, memory, { style: WS_CHILD, parent: dialog,
            menu: 42 });
        await call('SendDlgItemMessageW', [dialog, 42, WM_APP, W, L]);
        assert.equal(dispatched.at(-1).hwnd, child);
        assert.deepEqual(paramsOf(dispatched.at(-1)), [W, L]);
        // Set, and answered as set: past 2 GiB not by the dword's sign.
        await call('SetMessageExtraInfo', [L]);
        assert.equal(await call('SetMessageExtraInfo', [W]), L);
        assert.equal(await call('GetMessageExtraInfo', []), W);
    });

test('window lists reuse a snapshot until a field or the layout changes', ()=>{
    const { fns, hwnd, service, memory } = withWindow();
    const first = service.list();
    assert.equal(service.list(), first);
    fns.SetWindowLongA.handler([hwnd, -12, 73]);
    assert.equal(service.list()[0].id, 73);
    memory.putString(TITLE, 'Other');
    fns.DefWindowProcA.handler([hwnd, 0x000c, 0, TITLE]);
    assert.equal(service.list()[0].title, 'Other');
    assert.equal(first[0].title, 'Main');
    const child = createWindow(fns, memory, { style: 0x40000000, parent: hwnd });
    const children = service.list();
    assert.equal(children.length, 2);
    service.place(hwnd, 60, 20, 300, 200);
    const moved = service.list();
    assert.notEqual(moved[1].rect.left, children[1].rect.left);
    assert.equal(moved[1].rect.left, moved[0].client.left + moved[1].x);
    fns.DestroyWindow.handler([child]);
    assert.equal(service.list().length, 1);
    assert.equal(children.length, 2);
});

// --- What is waiting, in which order, for whom ---

/**
 * Two windows with everything a queue can hold waiting at once: a key, then a message posted to
 * each window, a click, a paint owed and the quit. The first window has the focus.
 */
function everythingWaiting(){
    const context = setup({ reply: message=>context.fns.DefWindowProcA.handler([message.hwnd,
        message.message, message.wParam, message.lParam]) });
    const { fns, memory, queue } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const [first, second] = [0, 1].map(()=>createWindow(fns, memory, { style: WS_VISIBLE }));
    const take = (/** @type {number[]} */ filter, how = PM_REMOVE)=>(
        fns.PeekMessageA.handler([MSG_BUFFER, ...filter, how]) === 0 ? null
            : [memory.u32(MSG_BUFFER + MSG.message), memory.u32(MSG_BUFFER + MSG.hwnd)]);
    while (take([0, 0, 0]))
    {
        fns.ValidateRect.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0]);
    }
    fns.SetFocus.handler([first]);
    while (take([0, 0, 0]))
    {
        fns.ValidateRect.handler([memory.u32(MSG_BUFFER + MSG.hwnd), 0]);
    }
    /** @param {number} message @param {number} wParam */
    const input = (message, wParam, x = 60, y = 80)=>queue.post({ hwnd: 0, message, wParam,
        lParam: 0, x, y, time: 0 });
    input(WM_KEYDOWN, 0x41);
    fns.PostMessageA.handler([first, WM_APP, 1, 0]);
    fns.PostMessageA.handler([second, WM_APP + 1, 2, 0]);
    fns.InvalidateRect.handler([first, 0, 0]);
    fns.PostQuitMessage.handler([5]);
    return { ...context, first, second, take, input };
}
const WM_APP = 0x8000;

test('posted messages, the quit, the input, a paint: in that order by either call', async()=>{
    for (const call of ['PeekMessageA', 'PeekMessageW', 'GetMessageA', 'GetMessageW'])
    {
        const { first, second, take, fns, memory } = everythingWaiting();
        const order = [[WM_APP, first], [WM_APP + 1, second], [WM_QUIT, 0],
            [WM_KEYDOWN, first], [WM_PAINT, first]];
        for (const expected of order)
        {
            assert.deepEqual(take([0, 0, 0], PM_NOREMOVE), expected, `${call}: a look`);
            assert.deepEqual(take([0, 0, 0], PM_NOREMOVE), expected, 'takes nothing');
            const answer = await (/** @type {any} */ (fns))[call].handler([MSG_BUFFER, 0, 0, 0,
                PM_REMOVE]);
            assert.equal(answer, call.startsWith('Get') && expected[0] === WM_QUIT ? 0 : 1);
            assert.deepEqual([memory.u32(MSG_BUFFER + MSG.message),
                memory.u32(MSG_BUFFER + MSG.hwnd)], expected, `${call} takes it`);
        }
        fns.ValidateRect.handler([first, 0]);
        assert.equal(take([0, 0, 0]), null);
    }
});

test('a filter by window or by range takes the first that passes it, the rest left waiting', ()=>{
    /** @type {[string, (w: any) => number[], (w: any) => (number[] | null)[]][]} */
    const cases = [
        ['the second window', w=>[w.second, 0, 0], w=>[[WM_APP + 1, w.second], [WM_QUIT, 0],
            null]],
        ['the first window', w=>[w.first, 0, 0], w=>[[WM_APP, w.first], [WM_QUIT, 0],
            [WM_KEYDOWN, w.first], [WM_PAINT, w.first]]],
        ['the keys', ()=>[0, 0x0100, 0x0109], w=>[[WM_QUIT, 0], [WM_KEYDOWN, w.first],
            null]],
        ['the paints', ()=>[0, WM_PAINT, WM_PAINT], w=>[[WM_QUIT, 0], [WM_PAINT, w.first]]],
        ['a range of the second window\'s', w=>[w.second, WM_APP, WM_APP], ()=>[
            [WM_QUIT, 0], null]],
    ];
    for (const [name, filter, expected] of cases)
    {
        const w = everythingWaiting();
        assert.deepEqual(expected(w).map(()=>w.take(filter(w))), expected(w), name);
    }
});

test('a key\'s character comes before the next key, and each key has the focus of its time', ()=>{
    const w = everythingWaiting();
    const { fns, memory, take, first, second, input } = w;
    input(WM_KEYDOWN, 0x42);
    assert.deepEqual([take([0, 0, 0]), take([0, 0, 0]), take([0, 0, 0]), take([0, 0, 0])],
        [[WM_APP, first], [WM_APP + 1, second], [WM_QUIT, 0], [WM_KEYDOWN, first]]);
    fns.TranslateMessage.handler([MSG_BUFFER]);
    assert.deepEqual(take([0, 0, 0]), [WM_CHAR, first]);
    assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 0x61);
    // The focus moved with the second key waiting: it is the new window's.
    fns.SetFocus.handler([second]);
    assert.deepEqual(take([first, WM_KEYDOWN, WM_KEYDOWN]), null, 'no longer the first\'s');
    assert.deepEqual(take([second, WM_KEYDOWN, WM_KEYDOWN]), [WM_KEYDOWN, second]);
    // Nor is one lost with the window it was pressed over.
    input(WM_KEYDOWN, 0x44);
    fns.DestroyWindow.handler([second]);
    fns.SetFocus.handler([first]);
    assert.deepEqual(take([0, WM_KEYDOWN, WM_KEYDOWN]), [WM_KEYDOWN, first]);
    assert.equal(memory.u32(MSG_BUFFER + MSG.wParam), 0x44);
    // One pressed while nothing had the focus is not lost.
    fns.SetFocus.handler([0]);
    fns.SetActiveWindow.handler([0]);
    input(WM_KEYDOWN, 0x43);
    fns.SetFocus.handler([first]);
    assert.deepEqual(take([0, WM_KEYDOWN, WM_KEYDOWN]), [WM_KEYDOWN, first]);
});

const [WM_ENABLE_SENT, WM_CANCELMODE] = [0x000a, 0x001f];

test('a window being disabled is told to give up what the mouse does in it, and then of it', ()=>{
    /** @type {any[]} */
    const heard = [];
    const context = setup({ reply: message=>{
        if ([WM_CANCELMODE, WM_ENABLE_SENT].includes(message.message))
        {
            heard.push([message.message, context.fns.IsWindowEnabled.handler([message.hwnd]),
                context.fns.GetCapture.handler()]);
        }
        return context.fns.DefWindowProcA.handler([message.hwnd, message.message,
            message.wParam, message.lParam]);
    } });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    fns.SetCapture.handler([hwnd]);
    assert.equal(fns.EnableWindow.handler([hwnd, 0]), 0);
    assert.equal(fns.EnableWindow.handler([hwnd, 0]), 1);
    assert.equal(fns.EnableWindow.handler([hwnd, 1]), 1);
    assert.deepEqual(heard, [[WM_CANCELMODE, 1, hwnd], [WM_ENABLE_SENT, 0, 0],
        [WM_ENABLE_SENT, 1, 0]]);
    // Another window's capture is not this one's to give up.
    const other = createWindow(fns, memory, { style: WS_VISIBLE });
    fns.SetCapture.handler([other]);
    fns.SendMessageA.handler([hwnd, WM_CANCELMODE, 0, 0]);
    assert.equal(fns.GetCapture.handler(), other);
});

test('a menu given up while its owner hears that it begins is never shown', async()=>{
    const [WM_ENTERMENULOOP, WM_EXITMENULOOP, WM_ENTERIDLE, WM_INITMENUPOPUP]
        = [0x0211, 0x0212, 0x0121, 0x0117];
    /** @type {number[]} */
    const heard = [];
    const context = setup({ reply: message=>{
        if ([WM_ENTERMENULOOP, WM_EXITMENULOOP, WM_ENTERIDLE, WM_INITMENUPOPUP]
            .includes(message.message))
        {
            heard.push(message.message);
        }
        return message.message === WM_ENTERMENULOOP
            ? context.fns.SendMessageA.handler([message.hwnd, WM_CANCELMODE, 0, 0])
            : context.fns.DefWindowProcA.handler([message.hwnd, message.message,
                message.wParam, message.lParam]);
    } });
    const { fns, memory } = context;
    putClass(memory);
    fns.RegisterClassA.handler([CLASS_STRUCT]);
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const menu = fns.CreatePopupMenu.handler();
    fns.AppendMenuA.handler([menu, 0, 7, 0]);
    assert.equal(await fns.TrackPopupMenu.handler([menu, 0, 10, 10, 0, hwnd, 0]), 1);
    assert.deepEqual(heard, [WM_ENTERMENULOOP, WM_EXITMENULOOP]);
});

const [WM_CAPTURECHANGED, WM_ENTERMENU, WM_ENTERIDLE, GUI_MENU] = [0x0215, 0x0211, 0x0121, 0x14];

/** Windows whose procedure `heard` is asked first. @param {(message: any) => any} heard */
const listening = heard=>{
    /** @type {any} */
    const context = setup({ heap: true, reply: message=>heard(message)
        ?? context.fns.DefWindowProcA.handler([message.hwnd, message.message, message.wParam,
            message.lParam]) });
    putClass(context.memory);
    context.fns.RegisterClassA.handler([CLASS_STRUCT]);
    return context;
};

test('the window losing the mouse is sent WM_CAPTURECHANGED, one that takes it again too', ()=>{
    /** @type {any[]} */
    const told = [];
    const { fns, memory } = listening(({ hwnd, message, lParam })=>{
        if (message === WM_CAPTURECHANGED)
        {
            told.push([hwnd, lParam >>> 0, fns.GetCapture.handler()]);
            return 0;
        }
        return undefined;
    });
    const [first, second] = [0, 1].map(()=>createWindow(fns, memory, { style: WS_VISIBLE }));
    const taken = (/** @type {any} */ name, /** @type {number[]} */ args)=>{
        told.length = 0;
        return [fns[name].handler(args), ...told];
    };
    assert.deepEqual(taken('SetCapture', [first]), [0]);
    assert.deepEqual(taken('SetCapture', [first]), [first, [first, first, first]]);
    assert.deepEqual(taken('SetCapture', [second]), [first, [first, second, second]]);
    assert.deepEqual(taken('ReleaseCapture', []), [1, [second, 0, 0]]);
    assert.deepEqual(taken('ReleaseCapture', []), [1]);
});

test('a menu takes the mouse from its owner too, and nobody takes it from the menu', async()=>{
    // user32's window tests (test_capture_4): the owner had the mouse, and goes when told.
    /** @type {any[]} */
    const seen = [];
    const menuState = ()=>{
        memory.putU32s(TEXT_BUFFER, [48]);
        assert.equal(fns.GetGUIThreadInfo.handler([0, TEXT_BUFFER]), 1);
        return [memory.u32(TEXT_BUFFER + 4), memory.u32(TEXT_BUFFER + 20)];
    };
    const { fns, memory } = listening(({ hwnd, message, lParam })=>{
        if (message !== WM_CAPTURECHANGED)
        {
            return undefined;
        }
        seen.push([lParam >>> 0, ...menuState(), fns.SetCapture.handler([hwnd]),
            fns.ReleaseCapture.handler([]), fns.GetCapture.handler()]);
        return fns.DestroyWindow.handler([hwnd]);
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const menu = fns.CreatePopupMenu.handler();
    fns.AppendMenuA.handler([menu, 0, 7, 0]);
    fns.SetCapture.handler([hwnd]);
    assert.deepEqual(menuState(), [0, 0]);
    assert.equal(await fns.TrackPopupMenu.handler([menu, 0x100, 10, 10, 0, hwnd, 0]), 0);
    assert.deepEqual(seen, [[hwnd, GUI_MENU, hwnd, 0, 0, hwnd]]);
    assert.deepEqual([fns.IsWindow.handler([hwnd]), ...menuState()], [0, 0, 0]);
});

test('a menu gives the mouse back before its popup closes', async()=>{
    /** @type {any[]} */
    const heard = [];
    const { fns, memory } = listening(({ hwnd, message })=>{
        if ([WM_ENTERMENU, WM_CAPTURECHANGED, 0x0125, 0x0212].includes(message))
        {
            heard.push([message, fns.GetCapture.handler()]);
        }
        return message === WM_ENTERIDLE ? fns.SendMessageA.handler([hwnd, WM_CANCELMODE, 0, 0])
            : undefined;
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const menu = fns.CreatePopupMenu.handler();
    fns.AppendMenuA.handler([menu, 0, 7, 0]);
    assert.equal(await fns.TrackPopupMenu.handler([menu, 0x100, 10, 10, 0, hwnd, 0]), 0);
    assert.deepEqual(heard, [[WM_ENTERMENU, 0], [WM_CAPTURECHANGED, 0], [0x0125, 0], [0x0212, 0]]);
});

test('a click is a click though the button is told that it loses the mouse', async()=>{
    const [DOWN, UP, COMMAND] = [0x0201, 0x0202, 0x0111];
    /** @type {any[]} */
    const commands = [];
    const { fns, memory } = listening(({ message, wParam, lParam })=>{
        if (message === COMMAND)
        {
            commands.push([wParam >>> 0, lParam >>> 0]);
        }
        return undefined;
    });
    const parent = createWindow(fns, memory, { style: WS_VISIBLE });
    const button = await fns.CreateWindowExA.handler([0, memory.putString(CLASS_NAME, 'button'), 0,
        WS_CHILD | WS_VISIBLE, 0, 0, 50, 20, parent, 9, HINSTANCE, 0]);
    // Twice: the second press finds the button as the first left it.
    for (let press = 0; press < 2; press++)
    {
        await fns.SendMessageA.handler([button, DOWN, 1, 5 << 16 | 5]);
        assert.equal(fns.GetCapture.handler(), button);
        await fns.SendMessageA.handler([button, UP, 0, 5 << 16 | 5]);
        assert.equal(fns.GetCapture.handler(), 0);
    }
    assert.deepEqual(commands, [[9, button], [9, button]]);
});

test('an open popup\'s items are where GetMenuItemRect says, and a click there chooses', async()=>{
    // user32's menu tests (click_menu) press where they are told an item is.
    const [MOVE, UP] = [0x0200, 0x0202];
    /** @type {any[]} */
    const found = [];
    const { fns, memory, queue } = listening(({ message })=>{
        if (message === WM_ENTERIDLE && found.length > 0)
        {
            // The click landed elsewhere: the menu is given up, not waited for.
            return fns.SendMessageA.handler([hwnd, WM_CANCELMODE, 0, 0]);
        }
        if (message === WM_ENTERIDLE)
        {
            for (const [index, owner] of [[0, hwnd], [1, hwnd], [1, 0]])
            {
                assert.equal(fns.GetMenuItemRect.handler([owner, menu, index, RECT_BUFFER]), 1);
                const [left, top] = [0, 4].map(at=>memory.u32(RECT_BUFFER + at) + 5);
                found.push(fns.MenuItemFromPoint.handler([owner, menu, left, top]));
                if (index === 1 && owner !== 0)
                {
                    queue.post({ hwnd, message: MOVE, wParam: 0, lParam: 0, x: left, y: top });
                    queue.post({ hwnd, message: UP, wParam: 0, lParam: 0, x: left, y: top });
                }
            }
            found.push(fns.MenuItemFromPoint.handler([hwnd, menu, 0, 0]));
        }
        return undefined;
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const menu = fns.CreatePopupMenu.handler();
    for (const id of [7, 8])
    {
        fns.AppendMenuA.handler([menu, 0, id, 0]);
    }
    // Relative to the window's client area while not shown: nothing before it was, its last
    // layout after (Wine's menu.c test_GetMenuItemRect, and click_menu where a click comes
    // before the popup), and nothing again once the menu is another.
    fns.SetWindowPos.handler([hwnd, 0, 30, 20, 0, 0, 0x5]);
    const rect = (/** @type {number} */ index)=>{
        assert.equal(fns.GetMenuItemRect.handler([hwnd, menu, index, RECT_BUFFER]), 1);
        return [0, 4, 8, 12].map(at=>memory.u32(RECT_BUFFER + at));
    };
    const [x, y] = rect(1);
    assert.deepEqual(rect(1), [x, y, x, y], 'never shown');
    assert.equal(await fns.TrackPopupMenu.handler([menu, 0x100, 40, 40, 0, hwnd, 0]), 8);
    assert.deepEqual(found, [0, 1, 1, -1]);
    const [first, second] = [rect(0), rect(1)];
    assert.ok(first[2] > first[0] && first[3] > first[1], 'its last showing\'s');
    assert.deepEqual([second[0], second[1]], [first[0], first[3]], 'under the first');
    assert.ok(first[0] - x < 8 && first[1] - y < 8, 'at the client area');
    fns.AppendMenuA.handler([menu, 0, 9, 0]);
    assert.deepEqual(rect(1), [x, y, x, y], 'and changed since');
});

test('GetMenuBarInfo says a followed bar has the focus, its item and the popup from it', async()=>{
    // Wine's menu.c asks at every message of the menu loop (test_menu_input's WndProc).
    const [ENTER, INIT, INITPOPUP, SELECT, UNINIT, EXIT] =
        [0x211, 0x116, 0x117, 0x11f, 0x125, 0x212];
    const [MF_BYPOSITION, MF_HILITE, NCDOWN, HTMENU] = [0x400, 0x80, 0xa1, 5];
    /** The bar's focus, the first item's and whether it has a popup, by message. */
    /** @type {[number, number[]][]} */
    const seen = [];
    const { fns, memory } = listening(({ message })=>{
        if ([ENTER, INIT, INITPOPUP, SELECT, UNINIT, EXIT, WM_ENTERIDLE].includes(message))
        {
            seen.push([message, info()]);
        }
        return message === WM_ENTERIDLE ? fns.SendMessageA.handler([hwnd, WM_CANCELMODE, 0, 0])
            : undefined;
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const [popup, bar] = [fns.CreatePopupMenu.handler(), fns.CreateMenu.handler([])];
    fns.AppendMenuA.handler([popup, 0, 7, 0]);
    fns.AppendMenuA.handler([bar, 0x10, popup, 0]);
    assert.equal(await fns.SetMenu.handler([hwnd, bar]), 1);
    const info = ()=>[0, 1].flatMap(item=>{
        memory.putU32s(RECT_BUFFER, [32]);
        assert.equal(fns.GetMenuBarInfo.handler([hwnd, -3, item, RECT_BUFFER]), 1);
        return [memory.u32(RECT_BUFFER + 28), Number(memory.u32(RECT_BUFFER + 24) !== 0)];
    }).concat(Number((fns.GetMenuState.handler([bar, 0, MF_BYPOSITION]) & MF_HILITE) !== 0));
    const still = [0, 0, 0, 0, 0];
    assert.deepEqual(info(), still);
    fns.GetMenuItemRect.handler([hwnd, bar, 0, RECT_BUFFER]);
    const [x, y] = [0, 4].map(at=>memory.u32(RECT_BUFFER + at) + 1);
    await fns.SendMessageA.handler([hwnd, NCDOWN, HTMENU, y << 16 | x]);
    assert.deepEqual(seen, [
        [ENTER, [3, 0, 1, 0, 0]], [INIT, [3, 0, 1, 0, 0]],
        [SELECT, [3, 0, 3, 0, 1]], [INITPOPUP, [3, 0, 3, 0, 1]],
        [WM_ENTERIDLE, [3, 0, 3, 1, 1]],
        [UNINIT, [3, 0, 3, 1, 1]], [SELECT, [3, 0, 1, 0, 0]], [EXIT, [3, 0, 1, 0, 0]]]);
    assert.deepEqual(info(), still, 'over');
});

test('Alt, F10 and Alt with a letter open the bar\'s menu by WM_SYSCOMMAND, SC_KEYMENU', async()=>{
    // Microsoft's WM_SYSKEYUP and WM_SYSCHAR pages; Wine's menu.c, test_menu_input.
    const [KEYDOWN, SYSDOWN, SYSUP, SYSCHAR, SYSCOMMAND] = [0x100, 0x104, 0x105, 0x106, 0x112];
    const [ENTER, SELECT, INITPOPUP] = [0x211, 0x11f, 0x117];
    const [MENU, F10, ESCAPE, SC_KEYMENU, MF_GRAYED] = [0x12, 0x79, 0x1b, 0xf100, 1];
    /** @type {number[][]} */
    const seen = [];
    let presses = 0;
    const { fns, memory, queue } = listening(({ hwnd: to, message, wParam, lParam })=>{
        if ([SYSCOMMAND, ENTER, INITPOPUP].includes(message)
            || (message === SELECT && wParam >>> 0 !== 0xffff0000))
        {
            seen.push([to, message, message === ENTER || message === INITPOPUP ? 0
                : message === SELECT ? wParam & 0xffff : wParam >>> 0,
            message === SYSCOMMAND ? lParam : 0]);
        }
        if (message === WM_ENTERIDLE)
        {
            assert.ok(++presses < 4, 'Escape ends it');
            queue.post({ hwnd, message: KEYDOWN, wParam: ESCAPE, lParam: 0 });
        }
        return undefined;
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const child = createWindow(fns, memory, { style: WS_VISIBLE | WS_CHILD, parent: hwnd });
    const [popup, bar] = [fns.CreatePopupMenu.handler(), fns.CreateMenu.handler([])];
    memory.putString(TEXT_BUFFER, '&Open');
    fns.AppendMenuA.handler([popup, 0, 7, TEXT_BUFFER]);
    memory.putString(TEXT_BUFFER, '&File');
    fns.AppendMenuA.handler([bar, 0x10, popup, TEXT_BUFFER]);
    memory.putString(TEXT_BUFFER, '&Gray');
    fns.AppendMenuA.handler([bar, MF_GRAYED, 8, TEXT_BUFFER]);
    /** @param {number[][]} messages @param {number} [to] */
    const told = async(messages, to = hwnd)=>{
        seen.length = 0;
        presses = 0;
        for (const [message, wParam] of messages)
        {
            await fns.SendMessageA.handler([to, message, wParam, 0]);
        }
        return seen.map(each=>each.slice(1));
    };
    const alt = [[SYSDOWN, MENU], [SYSUP, MENU]];
    assert.deepEqual(await told(alt), [[SYSCOMMAND, SC_KEYMENU, 0]], 'no menu: the command alone');
    assert.equal(await fns.SetMenu.handler([hwnd, bar]), 1);
    const opened = [[SYSCOMMAND, SC_KEYMENU, 0], [ENTER, 0, 0], [SELECT, 0, 0]];
    assert.deepEqual(await told(alt), opened, 'the first item chosen, nothing open');
    assert.deepEqual(await told([[SYSDOWN, F10], [SYSUP, F10]]), opened);
    assert.deepEqual(await told(alt, child), opened);
    assert.ok(seen.every(([to])=>to === hwnd), 'to the top-level window');
    assert.deepEqual(await told([[SYSDOWN, MENU], [SYSDOWN, 0x41], [SYSUP, MENU]]), [],
        'Alt let go after another key is no menu\'s');
    assert.deepEqual(await told([[SYSCHAR, 0x66]]), [[SYSCOMMAND, SC_KEYMENU, 0x66],
        [ENTER, 0, 0], [SELECT, 0, 0], [INITPOPUP, 0, 0], [SELECT, 7, 0]],
    'Alt+F: the menu of the letter');
    assert.deepEqual(await told([[SYSCHAR, 0x67]]),
        [[SYSCOMMAND, SC_KEYMENU, 0x67], [ENTER, 0, 0], [SELECT, 8, 0]], 'a gray one ends it');
    assert.deepEqual(await told([[SYSCHAR, 0x78]]),
        [[SYSCOMMAND, SC_KEYMENU, 0x78], [ENTER, 0, 0]], 'no such letter');
    assert.deepEqual(await told([[SYSCHAR, 0x0d]]), [], 'Alt+Enter is the program\'s');
    assert.deepEqual(await told([[SYSCHAR, 0x20]]), [[SYSCOMMAND, SC_KEYMENU, 0x20]],
        'the window\'s own menu, which is not there');
});

test('an item the program draws is offered the system font\'s height', async()=>{
    // user32's menu tests (test_menu_ownerdraw): as GetDialogBaseUnits says it.
    const [MEASURE, OWNERDRAW] = [0x002c, 0x100];
    /** @type {number[]} */
    const offered = [];
    const { fns, memory } = listening(({ hwnd, message, lParam })=>{
        if (message === MEASURE)
        {
            offered.push(memory.u32(lParam + 16));
            return 1;
        }
        return message === WM_ENTERIDLE ? fns.SendMessageA.handler([hwnd, WM_CANCELMODE, 0, 0])
            : undefined;
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const menu = fns.CreatePopupMenu.handler();
    fns.AppendMenuA.handler([menu, OWNERDRAW, 7, 0]);
    await fns.TrackPopupMenu.handler([menu, 0x100, 10, 10, 0, hwnd, 0]);
    assert.deepEqual(offered, [fns.GetDialogBaseUnits.handler([]) >>> 16]);
});

test('SC_KEYMENU follows the bar from the keyboard, a letter opening its item', async()=>{
    const [SYSCOMMAND, KEYMENU, SELECT, INITPOPUP] = [0x0112, 0xf100, 0x011f, 0x0117];
    /** @type {any[]} */
    let heard = [];
    let cancel = false;
    const { fns, memory } = listening(({ hwnd, message, wParam })=>{
        if ([WM_ENTERMENU, SELECT, INITPOPUP].includes(message))
        {
            heard.push([message, wParam & 0xffff]);
        }
        return message === WM_ENTERIDLE || cancel && message === WM_ENTERMENU
            ? fns.SendMessageA.handler([hwnd, WM_CANCELMODE, 0, 0]) : undefined;
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const child = createWindow(fns, memory, { style: WS_VISIBLE | WS_CHILD, parent: hwnd });
    const [bar, popup] = [fns.CreateMenu.handler(), fns.CreatePopupMenu.handler()];
    fns.AppendMenuA.handler([popup, 0, 7, 0]);
    fns.AppendMenuA.handler([bar, 0, 5, memory.putString(CLASS_NAME, '&Go')]);
    fns.AppendMenuA.handler([bar, 0x10, popup, memory.putString(CLASS_NAME, '&File')]);
    const keys = async(/** @type {number} */ to, /** @type {string} */ typed)=>{
        heard = [];
        assert.equal(await fns.SendMessageA.handler([to, SYSCOMMAND, KEYMENU,
            typed === '' ? 0 : typed.charCodeAt(0)]), 0);
        return heard;
    };
    assert.deepEqual(await keys(hwnd, ''), [], 'no menu, nothing to follow');
    fns.SetMenu.handler([hwnd, bar]);
    const ended = [SELECT, 0];
    assert.deepEqual(await keys(hwnd, ''), [[WM_ENTERMENU, 0], [SELECT, 5], ended]);
    assert.deepEqual(await keys(hwnd, ' '), [], 'the window\'s own menu, which is not there');
    const file = await keys(child, 'f');
    assert.ok(file.some(([message, of])=>message === INITPOPUP && of === (popup & 0xffff)),
        'from a control too');
    // user32's menu tests (test_menu_cancelmode): given up as it begins.
    cancel = true;
    assert.deepEqual(await keys(hwnd, ''), [[WM_ENTERMENU, 0], ended]);
});

test('an item the program draws is offered the system font\'s height', async()=>{
    // user32's menu tests (test_menu_ownerdraw): as GetDialogBaseUnits says it.
    const [MEASURE, OWNERDRAW] = [0x002c, 0x100];
    /** @type {number[]} */
    const offered = [];
    const { fns, memory } = listening(({ hwnd, message, lParam })=>{
        if (message === MEASURE)
        {
            offered.push(memory.u32(lParam + 16));
            return 1;
        }
        return message === WM_ENTERIDLE ? fns.SendMessageA.handler([hwnd, WM_CANCELMODE, 0, 0])
            : undefined;
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const menu = fns.CreatePopupMenu.handler();
    fns.AppendMenuA.handler([menu, OWNERDRAW, 7, 0]);
    await fns.TrackPopupMenu.handler([menu, 0x100, 10, 10, 0, hwnd, 0]);
    assert.deepEqual(offered, [fns.GetDialogBaseUnits.handler([]) >>> 16]);
});

test('SC_KEYMENU follows the bar from the keyboard, a letter opening its item', async()=>{
    const [SYSCOMMAND, KEYMENU, SELECT, INITPOPUP] = [0x0112, 0xf100, 0x011f, 0x0117];
    /** @type {any[]} */
    let heard = [];
    let cancel = false;
    const { fns, memory } = listening(({ hwnd, message, wParam })=>{
        if ([WM_ENTERMENU, SELECT, INITPOPUP].includes(message))
        {
            heard.push([message, wParam & 0xffff]);
        }
        return message === WM_ENTERIDLE || cancel && message === WM_ENTERMENU
            ? fns.SendMessageA.handler([hwnd, WM_CANCELMODE, 0, 0]) : undefined;
    });
    const hwnd = createWindow(fns, memory, { style: WS_VISIBLE });
    const child = createWindow(fns, memory, { style: WS_VISIBLE | WS_CHILD, parent: hwnd });
    const [bar, popup] = [fns.CreateMenu.handler(), fns.CreatePopupMenu.handler()];
    fns.AppendMenuA.handler([popup, 0, 7, 0]);
    fns.AppendMenuA.handler([bar, 0, 5, memory.putString(CLASS_NAME, '&Go')]);
    fns.AppendMenuA.handler([bar, 0x10, popup, memory.putString(CLASS_NAME, '&File')]);
    const keys = async(/** @type {number} */ to, /** @type {string} */ typed)=>{
        heard = [];
        assert.equal(await fns.SendMessageA.handler([to, SYSCOMMAND, KEYMENU,
            typed === '' ? 0 : typed.charCodeAt(0)]), 0);
        return heard;
    };
    assert.deepEqual(await keys(hwnd, ''), [], 'no menu, nothing to follow');
    fns.SetMenu.handler([hwnd, bar]);
    const ended = [SELECT, 0];
    assert.deepEqual(await keys(hwnd, ''), [[WM_ENTERMENU, 0], [SELECT, 5], ended]);
    assert.deepEqual(await keys(hwnd, ' '), [], 'the window\'s own menu, which is not there');
    const file = await keys(child, 'f');
    assert.ok(file.some(([message, of])=>message === INITPOPUP && of === (popup & 0xffff)),
        'from a control too');
    // user32's menu tests (test_menu_cancelmode): given up as it begins.
    cancel = true;
    assert.deepEqual(await keys(hwnd, ''), [[WM_ENTERMENU, 0], ended]);
});
