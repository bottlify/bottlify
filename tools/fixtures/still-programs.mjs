/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Small programs that show a few frames and leave the last one standing, for a comparison of
 * pictures (`tools/gates/player-gate.mjs`): each with the pixels its last picture has.
 */

import {
    IDIRECT3D8_SLOTS, IDIRECT3DDEVICE8_SLOTS,
} from '../../modules/core/src/layers/graphics/seam/vtables.js';
import { callProgram, le } from './call-program.mjs';
import { DDRAW_SAMPLES, ddrawStillProgram } from './ddraw-still-program.mjs';
import { FILM_STILL } from './film-programs.mjs';
import { GDI, PICTURE, onceProgram } from './once-programs.mjs';
import { vulkanProgram } from './vulkan-program.mjs';

const WIDTH = 640;
const HEIGHT = 480;
/** The frames before the last, each of another colour: one of them left standing is seen. */
const EARLIER = [0x800000, 0x008000];
const LAST = 0x204060;
const PATCH = 0xc08040;
const OVER = 0x3399cc;
const WS_POPUP_VISIBLE = 0x90000000;
const WS_EX_TOPMOST = 8;
const FOREVER = 0x7fffffff;
const RELEASE = 2;

/** @param {number} value */
const floatBits = value=>new Uint32Array(new Float32Array([value]).buffer)[0];
/** @param {number} value */
const f32 = value=>le(floatBits(value), 4);
/** @param {string} words */
const text = words=>[...Buffer.from(words), 0];
/** @param {readonly (readonly [string, number, string?])[]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);
/** A COLORREF of 0xRRGGBB. @param {number} rgb */
const colorref = rgb=>(rgb & 0xff) << 16 | rgb & 0xff00 | rgb >>> 16;

/** @typedef {{ x: number, y: number, rgb: number }} Sample */

// These read no messages, so each window is painted as it is made: one that owes a paint holds the
// screen back.
const window = {
    imports: ['CreateWindowExA', 'UpdateWindow', 'GetDC'],
    data: { className: text('STATIC'), title: text('still') },
    /** @param {import('./call-program.mjs').Writer} p */
    make: p=>{
        p.call('CreateWindowExA', 0, p.at('className'), p.at('title'), WS_POPUP_VISIBLE, 0, 0,
            WIDTH, HEIGHT, 0, 0, 0, 0);
        p.keep('window');
        p.call('UpdateWindow', { of: 'window' });
    },
};

/**
 * Direct3D 8 with the screen to itself: cleared, a patch cleared in it, a shaded triangle.
 *
 * @param {{ after: (p: import('./call-program.mjs').Writer,
 *     device: (name: string, ...args: import('./call-program.mjs').Arg[]) => void) => void,
 *     imports?: Record<string, string[]>, data?: Record<string, number[]>,
 *     variables?: string[] }} shape
 */
const direct3d8 = ({ after, imports = {}, data = {}, variables = [] })=>callProgram({
    bits: 32,
    imports: {
        'KERNEL32.dll': ['Sleep'],
        'USER32.dll': [...window.imports, ...imports['USER32.dll'] ?? []],
        'D3D8.dll': ['Direct3DCreate8'],
        ...imports['GDI32.dll'] ? { 'GDI32.dll': imports['GDI32.dll'] } : {},
    },
    cells: [],
    variables: ['window', 'direct3d', 'device', ...variables],
    data: {
        ...window.data,
        // 640x480 X8R8G8B8, one back buffer, DISCARD, exclusive.
        present: [WIDTH, HEIGHT, 22, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0].flatMap(word=>le(word, 4)),
        patch: [400, 40, 600, 140].flatMap(word=>le(word, 4)),
        vertices: [[40, 440, 0xffff0000], [320, 200, 0xff00ff00], [600, 440, 0xff0000ff]]
            .flatMap(([x, y, colour])=>[...f32(x), ...f32(y), ...f32(0.5), ...f32(1),
                ...le(colour, 4)]),
        ...data,
    },
    routines: {},
    main: p=>{
        /** @param {string} name @param {import('./call-program.mjs').Arg[]} args */
        const device = (name, ...args)=>
            p.method('device', slotIn(IDIRECT3DDEVICE8_SLOTS, name), ...args);
        window.make(p);
        p.call('Direct3DCreate8', 220);
        p.keep('direct3d');
        p.method('direct3d', slotIn(IDIRECT3D8_SLOTS, 'CreateDevice'), 0, 1, { of: 'window' },
            0x20, p.at('present'), p.at('device'));
        device('SetVertexShader', 0x44);
        for (const colour of [...EARLIER, LAST])
        {
            device('Clear', 0, 0, 1, 0xff000000 + colour, floatBits(1), 0);
            device('Clear', 1, p.at('patch'), 1, 0xff000000 + PATCH, floatBits(1), 0);
            device('BeginScene');
            device('DrawPrimitiveUP', 4, 1, p.at('vertices'), 20);
            device('EndScene');
            device('Present', 0, 0, 0, 0);
        }
        after(p, device);
    },
});

/** @type {Sample[]} */
const DRAWN = [{ x: 5, y: 5, rgb: LAST }, { x: 630, y: 200, rgb: LAST },
    { x: 500, y: 90, rgb: PATCH }];

/** A program that ends stays so long: at once, it is gone before a busy machine drew it. */
const BRIEFLY = 3000;

/** @param {number} asleep  the milliseconds it stays once drawn */
const openGl = asleep=>callProgram({
    bits: 32,
    imports: {
        'KERNEL32.dll': ['Sleep'],
        'USER32.dll': [...window.imports, 'InvalidateRect'],
        'GDI32.dll': ['ChoosePixelFormat', 'SetPixelFormat', 'SwapBuffers'],
        'OPENGL32.dll': ['wglCreateContext', 'wglMakeCurrent', 'glClearColor', 'glClear',
            'glEnable', 'glDisable', 'glScissor', 'glBegin', 'glColor3ub', 'glVertex2f', 'glEnd'],
    },
    cells: [],
    variables: ['window', 'dc', 'format', 'context'],
    data: {
        ...window.data,
        // PIXELFORMATDESCRIPTOR: 40 bytes, version 1, to a window, OpenGL, two buffers, 32 bits.
        wanted: [40, 0, 1, 0, 0x25, 0, 0, 0, 0, 32, ...new Array(30).fill(0)],
    },
    routines: {},
    main: p=>{
        /** @param {number} rgb */
        const clear = rgb=>{
            p.call('glClearColor', ...[rgb >>> 16, rgb >>> 8 & 0xff, rgb & 0xff].map(value=>
                floatBits(value / 255)), floatBits(1));
            p.call('glClear', 0x4000);
        };
        window.make(p);
        p.call('GetDC', { of: 'window' });
        p.keep('dc');
        p.call('ChoosePixelFormat', { of: 'dc' }, p.at('wanted'));
        p.keep('format');
        p.call('SetPixelFormat', { of: 'dc' }, { of: 'format' }, p.at('wanted'));
        p.call('wglCreateContext', { of: 'dc' });
        p.keep('context');
        p.call('wglMakeCurrent', { of: 'dc' }, { of: 'context' });
        for (const colour of [...EARLIER, LAST])
        {
            clear(colour);
            p.call('glEnable', 0x0c11);
            // From the bottom: rows 40 to 140 of the picture.
            p.call('glScissor', 400, HEIGHT - 140, 200, 100);
            clear(PATCH);
            p.call('glDisable', 0x0c11);
            p.call('glBegin', 4);
            for (const [x, y, ...rgb] of [[-0.8, -0.8, 255, 0, 0], [0, 0.1, 0, 255, 0],
                [0.8, -0.8, 0, 0, 255]])
            {
                p.call('glColor3ub', ...rgb);
                p.call('glVertex2f', floatBits(x), floatBits(y));
            }
            p.call('glEnd');
            p.call('SwapBuffers', { of: 'dc' });
        }
        // Painted once more: its picture is OpenGL's, whatever GDI has of the window.
        p.call('InvalidateRect', { of: 'window' }, 0, 1);
        p.call('UpdateWindow', { of: 'window' });
        p.call('Sleep', asleep);
    },
});

/** @param {import('./call-program.mjs').Writer} p */
const stay = p=>p.call('Sleep', FOREVER);

/** A window as large as the screen, filled. */
const gdiWindow = ()=>callProgram({
    bits: 32,
    imports: { 'KERNEL32.dll': ['Sleep'], 'USER32.dll': [...window.imports, 'FillRect'],
        'GDI32.dll': ['CreateSolidBrush', 'GdiFlush'] },
    cells: [],
    variables: ['window', 'dc', 'brush'],
    data: { ...window.data, all: [0, 0, WIDTH, HEIGHT].flatMap(word=>le(word, 4)) },
    routines: {},
    main: p=>{
        window.make(p);
        p.call('GetDC', { of: 'window' });
        p.keep('dc');
        p.call('CreateSolidBrush', colorref(LAST));
        p.keep('brush');
        p.call('FillRect', { of: 'dc' }, p.at('all'), { of: 'brush' });
        p.call('GdiFlush');
        stay(p);
    },
});

/** A window GDI draws, for a program of `direct3d8`: what it needs, and the calls. */
const OVER_NEEDS = {
    imports: { 'USER32.dll': ['FillRect'], 'GDI32.dll': ['CreateSolidBrush', 'GdiFlush'] },
    variables: ['over', 'dc', 'brush'],
    data: { all: [0, 0, 200, 120].flatMap(word=>le(word, 4)) },
};
/** @param {import('./call-program.mjs').Writer} p */
const putOver = p=>{
    p.call('CreateWindowExA', WS_EX_TOPMOST, p.at('className'), p.at('title'),
        WS_POPUP_VISIBLE, 100, 80, 200, 120, { of: 'window' }, 0, 0, 0);
    p.keep('over');
    p.call('UpdateWindow', { of: 'over' });
    p.call('GetDC', { of: 'over' });
    p.keep('dc');
    p.call('CreateSolidBrush', colorref(OVER));
    p.keep('brush');
    p.call('FillRect', { of: 'dc' }, p.at('all'), { of: 'brush' });
    p.call('GdiFlush');
};
/** Its corners, and the pixels just outside them over a picture. @param {number} rgb */
const overIn = rgb=>[{ x: 100, y: 80, rgb: OVER }, { x: 299, y: 199, rgb: OVER },
    { x: 99, y: 79, rgb }, { x: 300, y: 200, rgb }];

/** A window GDI draws, over the picture a device has the screen with. */
const WINDOW_OVER = {
    program: ()=>direct3d8({ ...OVER_NEEDS, after: p=>{
        putOver(p);
        stay(p);
    } }),
    samples: [...DRAWN, ...overIn(LAST)],
};

/** The colour of the frame a program shows while its page is hidden, and of the half after it. */
const [LATER, HALF] = [0x804020, 0x00ffff];
/** How long it waits for that: the page is hidden, shown and hidden again before. */
const WAKES = 15000;
/** The program ends where the last call was refused. @param {import('./call-program.mjs').Writer} p */
const orEnd = p=>{
    p.bytes.push(0x85, 0xc0, 0x74, 0); // test eax, eax; jz past the call
    const from = p.bytes.length;
    p.call('ExitProcess', 1);
    p.bytes[from - 1] = p.bytes.length - from;
};
/** The half of a frame drawn after the last present and sent to the GPU, by reading it back.
 * @param {import('./call-program.mjs').Writer} p
 * @param {(name: string, ...args: import('./call-program.mjs').Arg[]) => void} device
 * @param {number} [width] @param {number} [height] */
const halfFrame = (p, device, width = WIDTH, height = HEIGHT)=>{
    device('Clear', 0, 0, 1, 0xff000000 + HALF, floatBits(1), 0);
    device('GetBackBuffer', 0, 0, p.at('back'));
    device('CreateImageSurface', width, height, 22, p.at('read'));
    device('CopyRects', { of: 'back' }, 0, 0, { of: 'read' }, 0);
};

/**
 * Shows its next frame long after the first ones, begins another, and has a window over the one
 * shown: the picture under it is made from what the screen keeps, not from what is drawn since.
 */
const HIDDEN = {
    program: ()=>direct3d8({
        ...OVER_NEEDS,
        variables: [...OVER_NEEDS.variables, 'back', 'read'],
        after: (p, device)=>{
            halfFrame(p, device);
            p.call('Sleep', WAKES);
            device('Clear', 0, 0, 1, 0xff000000 + LATER, floatBits(1), 0);
            device('Present', 0, 0, 0, 0);
            halfFrame(p, device);
            putOver(p);
            stay(p);
        },
    }),
    samples: DRAWN,
    later: [{ x: 5, y: 5, rgb: LATER }, { x: 500, y: 90, rgb: LATER }, ...overIn(LATER)],
};

/** Half a frame drawn, then its size changed and nothing shown after it; and a window over. */
const RESET = {
    program: ()=>direct3d8({
        ...OVER_NEEDS,
        variables: [...OVER_NEEDS.variables, 'back', 'read'],
        data: { ...OVER_NEEDS.data, smaller: [320, 240, 22, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0]
            .flatMap(word=>le(word, 4)) },
        after: (p, device)=>{
            p.call('Sleep', 500);
            halfFrame(p, device);
            p.method('back', RELEASE);
            p.method('read', RELEASE);
            device('Reset', p.at('smaller'));
            orEnd(p);
            halfFrame(p, device, 320, 240);
            putOver(p);
            stay(p);
        },
    }),
    samples: [...DRAWN, ...overIn(LAST)],
};

/**
 * One picture in a window that owes a paint, `small` or the screen's size; with `letsGo` its
 * maker released and GDI in the window after it.
 *
 * @param {string} api @param {{ small?: boolean, letsGo?: boolean, concurrency?: number,
 *     executors?: number }} [how]
 */
const once = (api, { small = false, letsGo = false, concurrency = 1,
    executors = concurrency } = {})=>({
    // Let go at once: a picture that stood a while would be taken for the last.
    program: ()=>onceProgram(api, { letsGo, lingers: 100, ...small ? { width: 320, height: 240 }
        : { width: WIDTH, height: HEIGHT } }),
    samples: [{ x: 5, y: 5, rgb: letsGo ? GDI : PICTURE }], concurrency, executors });

/** @param {Parameters<typeof ddrawStillProgram>[0]} how */
const ddraw = how=>({ program: ()=>ddrawStillProgram(how), samples: [...DDRAW_SAMPLES] });

/**
 * `ends`: the program is over with its last frame, which stays on the screen; `ownDevice`: it
 * draws on the engine's thread, which has a GPU device then; `concurrency`, the run's, and
 * `executors`, its process's; one each where not named; `later`: what it shows by a frame drawn
 * while the page is hidden; `falls`: played again in the same canvas once its engine's thread
 * failed; `files`: what lies beside it; `says`: what it writes to its standard output once
 * it is where it is to be looked at; `needs`: a file of the build's it is not played without.
 *
 * @type {Record<string, { program: () => Uint8Array, samples: Sample[], ends?: boolean,
 *     ownDevice?: boolean, concurrency?: number, executors?: number, later?: Sample[],
 *     falls?: boolean, files?: () => Record<string, Uint8Array>, says?: string,
 *     needs?: string }>}
 */
export const STILL = {
    d3d8: { program: ()=>direct3d8({ after: stay }), samples: DRAWN },
    hidden: HIDDEN,
    'hidden-apart': { ...HIDDEN, concurrency: 2, executors: 2 },
    reset: RESET,
    gl: { program: ()=>openGl(FOREVER), samples: DRAWN },
    'gl-falls': { program: ()=>openGl(FOREVER), samples: DRAWN, falls: true },
    vulkan: { program: ()=>vulkanProgram({ width: WIDTH, height: HEIGHT,
        colours: [...EARLIER, LAST] }), samples: DRAWN.filter(({ rgb })=>rgb === LAST),
    ownDevice: true },
    // Its surface comes to the screen from a worker of the program's own.
    apart: { program: gdiWindow, samples: DRAWN.filter(({ rgb })=>rgb === LAST), concurrency: 2 },
    // DirectDraw at each depth a mode has, in a window, and of a 64-bit program.
    'ddraw-8': ddraw({ depth: 8 }),
    'ddraw-16': ddraw({ depth: 16 }),
    'ddraw-32': ddraw({ depth: 32 }),
    'ddraw-window': ddraw({}),
    'ddraw-64': ddraw({ depth: 16, bits: 64 }),
    'window-over': WINDOW_OVER,
    'window-over-apart': { ...WINDOW_OVER, concurrency: 2, executors: 2 },
    ends: { program: ()=>direct3d8({ after: p=>p.call('Sleep', BRIEFLY) }), samples: DRAWN,
        ends: true },
    'gl-ends': { program: ()=>openGl(BRIEFLY), samples: DRAWN, ends: true },
    // Each drawing API's one picture, and GDI's once that API is gone.
    'once-gl': once('gl', { small: true }),
    'once-gl-apart': once('gl', { small: true, concurrency: 2 }),
    'once-d3d9': once('d3d9'),
    'once-d3d9-apart': once('d3d9', { concurrency: 2 }),
    'once-d3d7': once('d3d7'),
    'once-ddraw7': once('ddraw7', { concurrency: 2 }),
    'once-d3d11': once('d3d11', { executors: 2 }),
    'gone-d3d11': once('d3d11', { letsGo: true, concurrency: 2 }),
    'gone-gl': once('gl', { letsGo: true, executors: 2 }),
    'gone-gl-small': once('gl', { small: true, letsGo: true }),
    'gone-d3d9': once('d3d9', { letsGo: true, concurrency: 2 }),
    ...FILM_STILL,
};
