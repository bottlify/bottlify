/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The libraries a program links against to reach any of this.
 *
 * Every drawing API in this layer is unreachable without these: a program does
 * not construct a Direct3D object, it calls `Direct3DCreate8` in `d3d8.dll` and
 * is handed one. So these tables are shaped exactly like a win32 library's --
 * `{ Name: { argBytes, handler } }` -- and the caller assembling the process
 * binds them the same way, with no special case for graphics.
 *
 * The COM entry points are thin by design. Each makes one object and publishes
 * one interface; everything a program does afterwards goes through the vtable
 * rather than through here, which is why this file is short and `d3d8.js` is
 * not.
 *
 * OpenGL has no COM at all -- its entry points are flat C functions, several
 * hundred of them -- so its table is built from the argument-size list that
 * `opengl/exports.js` keeps rather than written out here.
 */

import { ARGUMENT_WORDS, argumentShape } from '../opengl/exports.js';
import { createGlu } from '../glu/exports.js';
import { createComObject } from '../../win32/ole32/objects.js';
import { createCountCells, createPublisher } from './com.js';
import { createDirect3D8Seam } from './d3d8.js';
import { createDirect3D9Seam } from './d3d9.js';
import { createDirect3D10Seam } from './d3d10.js';
import { createVulkanSeam } from './vulkan.js';
import { createDirectDrawSeam } from './ddraw.js';
import { readGuid } from '../../../system/guid.js';
import { refreshOf } from '../../win32/user32/display.js';
import { createDirect3D7Seam } from './d3d7.js';
import { createLegacyDirect3DSeam } from './d3dlegacy.js';
import { IID_IDirectDraw7, IID_IDirectDrawClipper } from './iids.js';
import { createFields, D3DCAPS8 } from './structs.js';
import { GL_COMMANDS } from '../opengl/commands.js';
import { commandCode } from './routines/command.js';
import { createShaderValidator } from './shader-validator.js';
import { createPresentedWindow } from './present-window.js';
import { createFocusWindows } from './focus.js';
import { DEVICE_STATE } from '../d3d9/device.js';
import { wholeAddress } from '../../../system/address.js';
import { argBytesOf } from '../../../system/signature.js';
import { LIBRARIES_32 } from '../../../system/libraries-32.js';

const DD_OK = 0;
/** @typedef {import('../opengl/pixelformat.js').PixelFormatInput} PixelFormatInput */

/** DDERR_INVALIDPARAMS. */
const DDERR_INVALIDPARAMS = 0x80070057 | 0;
const CLASS_E_NOAGGREGATION = 0x80040110 | 0;
const S_OK = 0;
const E_FAIL = 0x80004005 | 0;
/**
 * The shader validator's class and interface, both ours: Windows publishes no
 * identifier for either.
 */
const SHADER_VALIDATOR = '{6c4b1bd5-2f36-4b9e-9a41-3d0b7f1e8c27}';
/**
 * gdi32's half of OpenGL in a bottle without OpenGL: the answers of a machine
 * with no OpenGL driver -- no pixel format, none set, no swap.
 */
const NO_OPENGL = Object.freeze({
    pixelFormat: Object.freeze({
        size: ()=>0, count: ()=>0, choose: ()=>0, describe: ()=>null, set: ()=>false, get: ()=>0,
    }),
    swapBuffers: ()=>0,
    entry: ()=>null,
});
/** The shader versions Direct3D 8 validates: vs_1_0-1_1 and ps_1_0-1_4. */
const VERTEX_SHADER_VERSIONS = [0xfffe0100, 0xfffe0101];
const PIXEL_SHADER_VERSIONS = [0xffff0100, 0xffff0101, 0xffff0102, 0xffff0103, 0xffff0104];
/** A shader's end token and comment opcode, a declaration's end, and a read of past them. */
const SHADER_END = 0x0000ffff;
const SHADER_COMMENT = 0xfffe;
const DECLARATION_END = 0xffffffff;
const SHADER_TOKEN_CAP = 0x10000;
/** D3DSPR_INPUT and D3DSPR_CONST, a parameter's register types. */
const REGISTER_INPUT = 1;
const REGISTER_CONSTANT = 2;
/** E_OUTOFMEMORY, which is what a create that cannot make an object reports. */
const E_OUTOFMEMORY = 0x8007000e | 0;
/** DirectDrawCreate's device pointer that asks for the emulation alone. */
const DDCREATE_HARDWAREONLY = 1;
const DDCREATE_EMULATIONONLY = 2;

/** The libraries the Direct3D 10 and 11 seam answers: either version's, and DXGI's. */
/**
 * The stores a Direct3D 9 device's constructor begins with: its vtable into
 * the object, then two fields from EAX. `mov dword [esi], imm32` (the table,
 * written once a device exists, `vtableDecoy`), `mov [esi+disp32], eax` twice.
 */
const VTABLE_STORE = /** @type {number[]} */ ([0xc7, 0x06, 0, 0, 0, 0, 0x89, 0x86, 4, 0, 0, 0,
    0x89, 0x86, 8, 0, 0, 0]);
/** IDirect3DDevice9's methods, IUnknown's three among them. */
const DEVICE_VTABLE_WORDS = 119;
/** The export the copy of a device's vtable is, which no program imports. */
const DEVICE_VTABLE_COPY = 'D3D9DeviceVtable';

const DXGI_LIBRARIES = ['D3D10.dll', 'D3D10_1.dll', 'D3D11.dll', 'DXGI.dll',
    'D3DCompiler_43.dll', 'D3DCOMPILER_47.dll'];

/**
 * Every entry point in one place.
 *
 * @param {Object} deps
 * @param {any} deps.graphics   The graphics api: create(name), available().
 * @param {readonly string[]} [deps.only]  The libraries this bottle has
 *        (`choice.js`); every library when absent. The others are neither in
 *        the table nor built.
 * @param {any} deps.memory     readMemory/writeMemory.
 * @param {(object: any, interfaceId: string) => number} deps.publishInterface
 * @param {(object: any, interfaceId: string) => boolean} [deps.unpublishInterface]
 *        The bridge's way to give back an interface the program has no
 *        Release for.
 * @param {() => any} deps.screen
 * @param {import('./ddraw.js').SurfaceDcServices} [deps.gdi]
 *        How a DirectDraw surface gets a device context GDI can draw through.
 * @param {(surface: import('./ddraw.js').PresentedSurface, window?: number,
 *     exclusive?: boolean) => void} [deps.present]
 *        Told whenever the DirectDraw primary surface may have changed.
 * @param {() => Promise<void> | null} [deps.flipQueued]
 *        A flip queued a frame of the primary: what the call waits on before
 *        it answers, or null (`webgpu/internal/latency.js`).
 * @param {any} [deps.publisher]
 *        The publisher to share, for a caller that needs the way back from a
 *        pointer to the object; one is made otherwise.
 * @param {(call: { entry: number, args: number[], thread?: any })
 *          => Promise<number>} [deps.callGuest]
 * @param {() => any} [deps.currentThread]
 *        The bridge's way into guest code, which the DirectDraw enumerations need.
 * @param {{ allocate: (bytes: number) => number, free?: (address: number) => void }} [deps.scratch]
 *        Guest memory for what a callback is shown.
 * @param {(name: string) => import('../../cache/scratch.js').Scratch} [deps.scratches]
 *        Host memory a library keeps between calls, held in the run's cache: a
 *        blit's rooms.
 * @param {() => import('../d3d7/device.js').RenderServices} [deps.render]
 *        What a Direct3D 7 device draws with, reached when one is first made.
 * @param {(bytes: number) => number} [deps.allocate]
 *        Guest memory for the state a program sets without crossing into the host.
 * @param {(bytes: number, unbroken?: boolean) => number} [deps.allocateCode]  pages of
 *        their own for the guest code a seam writes, where a store beside it cannot
 *        invalidate it, and which no slice ends inside unless `unbroken` is false
 * @param {(address: number) => void} [deps.free]
 *        And the way to give it back, for a map a program has finished with.
 * @param {(bytes: number) => number} [deps.processHeapAllocate]
 *        A block of the process heap, for what a program frees with HeapFree.
 * @param {(name: string) => number} [deps.exportAddress]
 *        The guest address of one of OPENGL32's own exports, which is what
 *        wglGetProcAddress answers for a core name.
 * @param {(module: string, name: string) => number} [deps.moduleExportAddress]
 *        The guest address of any module's export, once the module is placed.
 * @param {(api: string, detail: string, severity?: 'loss') => void} [deps.divergence]
 * @param {(cursor: import('./d3d8.js').CursorNotice) => void} [deps.cursor]
 * @param {(x: number, y: number) => void} [deps.placeCursor]  The system's cursor put somewhere.
 * @param {() => { x: number, y: number } | null} [deps.cursorAt]  Where it is.
 * @param {(width: number, height: number,
 *          where?: { window?: number, fullscreen?: boolean, announce?: boolean },
 *          ) => void} [deps.resolution]
 * @param {(window: number) => { width: number, height: number } | null}
 *     [deps.windowClientSize]
 *        A window's client area, which is the size a back buffer asked for as
 *        zero by zero takes.
 * @param {(window: number) => boolean} [deps.windowExists]  Even while hidden.
 * @param {(window: number) => boolean} [deps.windowShown]  Whether a window and its
 *     ancestors are shown, which decides whether a Direct3D 8 or 9 present into it is.
 * @param {(hwnd: number) => { left: number, top: number, right: number, bottom: number }
 *     | null} [deps.windowClient]  and where it lies on the screen, which a DirectDraw
 *     clipper given the window clips to
 * @param {import('../webgpu/internal/presenter.js').DisplayGamma} [deps.gamma]
 *        The display's gamma ramp, which a DirectDraw primary's sets. The
 *        Direct3D 8 and 9 devices reach it through the objects `graphics`
 *        makes, which carry it from the layer.
 * @param {() => boolean} [deps.deactivated]
 *        Whether the application has been told it is not the active one,
 *        which is when a DirectDraw object loses exclusive mode.
 * @param {() => number} [deps.deactivations]
 *        How many times it has been, each of which loses an exclusive
 *        owner's video memory.
 * @param {() => number} [deps.now]
 *        The clock the display's raster runs on, in milliseconds; the host's
 *        when none is given.
 * @param {() => number} [deps.refresh]
 *        The display's rate, in hertz: what its raster and a beat-synced
 *        Present run at and its current mode reports. REFRESH_HZ when none
 *        is given.
 * @param {() => void} [deps.presented]  Told of every frame a Direct3D 8 or 9 device presents.
 * @param {(deadline: number, result: number) => any} [deps.waitUntil]
 *        Stops the calling thread until that time of `now`'s clock, where its
 *        call answers `result`: how a Direct3D 8 or 9 Present waits for the
 *        blank. Absent, a Present answers at once.
 * @param {(ms: number, run: () => void) => void} [deps.schedule]
 *        How a wait for the vertical blank is woken; a host timer when none is
 *        given.
 * @param {number} [deps.ringBytes]  A device's command ring's size (`shadow.js`).
 * @param {import('./shadow.js').ShadowPhases} [deps.phases]
 *        Where a Direct3D 8 or 9 device's entry work is timed (`shadow.js` `sync`).
 * @param {boolean} [deps.guestCode]
 *        Whether Direct3D 8 and 9 answer and record in the guest -- the state
 *        block, the command ring, the getters and the counts -- or trap every
 *        call; on unless false.
 * @param {4 | 8} [deps.pointerSize]
 *        8 for a 64-bit process: what Direct3D 9 and OpenGL lay out and write
 *        back as a pointer or a handle is eight bytes there, and guest code,
 *        which is i386, is off.
 * @param {(value: number) => void} [deps.floatResult]
 *        Where a method's float answer goes when the caller reads it from a
 *        register the bridge does not set: XMM0, in a 64-bit process.
 * @param {{ create: (options: { manualReset: boolean, signalled: boolean }) => number,
 *     set: (handle: number) => void }} [deps.events]
 *        Kernel events by handle, which DXGI hands out and sets.
 * @param {{ open: (key: number) => number, resolve: (handle: number) => number | null }}
 *     [deps.sharedHandles]  The NT handles DXGI's shared resources are named by.
 * @param {(name: string) => { handler: (args: number[]) => unknown } | undefined}
 *     [deps.user32]  user32's functions by name, which a full-screen Direct3D 8 or 9
 *     device calls on its windows (`focus.js`)
 * @param {(name: string, handler: (args: number[]) => unknown) => number} [deps.procedure]
 *        A window procedure of the host's, as a guest address.
 * @param {<T>(thread: unknown, fn: () => T) => T} [deps.answering]
 *        Runs `fn` as the call of `thread`, for what the device's windows hear
 *        after a wait.
 * @param {(hwnd: number) => void} [deps.cover]
 *        Makes a window the one a full-screen device presents into, its frame
 *        taking no room.
 * @param {string[]} [deps.guestTraps]
 *        With guest code on, the parts of it kept as traps all the same: methods
 *        by name, or the groups `getters`, `ring`, `locks`, `levels` and
 *        `counts`, and `moves`, a buffer's DISCARD under draws that the lock
 *        would answer by moving it onto a spare storage -- for finding which
 *        part a fault is in.
 * @returns {{ libraries: Record<string, Record<string, any>>,
 *             opengl: { pixelFormat: { size: () => number, count: () => number,
 *                                      choose: (bytes: PixelFormatInput) => number,
 *                                      describe: (index: number, bytes: number) =>
 *                                          Uint8Array | null,
 *                                      set: (hdc: number, index: number) => boolean,
 *                                      get: (hdc: number) => number },
 *                       swapBuffers: (hdc: number) => number | Promise<number>,
 *                       entry: (name: string) => ((args: number[]) => number) | null },
 *             diagnostics: () => any,
 *             figures: () => import('../figures.js').FrameFigures | null,
 *             drainRings: (least: number) => number,
 *             shadow: () => any, screenHeld: () => number,
 *             presentedWindow: () => { window: number, fullscreen: boolean } | null,
 *             shownIn: import('./present-window.js').ShownIn, windowRepainted: () => void }}
 */
export function createGraphicsLibraries(
    { graphics, only, memory, publishInterface, unpublishInterface, screen, gdi, present,
        flipQueued, publisher: shared, callGuest,
        free, exportAddress, moduleExportAddress, processHeapAllocate,
        currentThread,
        scratch, scratches, render, allocate, allocateCode, divergence, cursor, placeCursor,
        cursorAt, resolution, windowClientSize, windowExists, windowShown,
        windowClient, gamma, deactivated, deactivations, now = ()=>performance.now(), waitUntil,
        presented,
        refresh = ()=>refreshOf(screen()), guestCode: guestCodeAsked = true, phases, ringBytes,
        guestTraps = [], pointerSize = 4, floatResult, events, sharedHandles, user32, procedure,
        answering,
        cover,
        schedule = (ms, run)=>{
            setTimeout(run, ms);
        } },
)
{
    // A 64-bit process runs no i386: of the guest code here Direct3D 9's
    // routines are built for its width, routine by routine
    // (`routines/assemble.js`, `Width`), Direct3D 10 and 11's ring from one
    // source compiled for both (`d3d10-inguest.js`), and the counts
    // (`createVtables`'s x86-64 AddRef and Release); every other routine is a
    // trap there.
    const guestCode = guestCodeAsked && pointerSize === 4;
    const guestCode9 = guestCodeAsked;
    const publisher = shared ?? createPublisher({
        publishInterface, unpublishInterface, currentThread,
        cells: guestCodeAsked && !guestTraps.includes('counts') && allocate && memory?.readU32
            && memory.writeU32
            ? createCountCells({ allocate, memory }) : undefined,
    });
    const fields = createFields(memory);

    /**
     * What a Direct3D 8 shader is judged on: a version Direct3D 8 knows and
     * the caps, when given, run; for a vertex shader, constants within the
     * caps' count and inputs its declaration, when given, maps. The answer's
     * reason, or null when it is valid.
     *
     * @param {number} code @param {number} caps @param {number} declaration
     * @param {{ versions: number[], capsVersion: number, capsConstants?: number }} kind
     * @returns {string | null}
     */
    const shaderFault = (code, caps, declaration, kind)=>{
        if ((code >>> 0) === 0)
        {
            return 'No shader was given.';
        }
        const version = fields.readU32(wholeAddress(code)) >>> 0;
        if (!kind.versions.includes(version))
        {
            return `Shader version ${version.toString(16)} is not valid.`;
        }
        if ((caps >>> 0) !== 0
            && (version & 0xffff)
                > (fields.readU32(wholeAddress(caps) + kind.capsVersion) & 0xffff))
        {
            return 'The shader version is higher than the device supports.';
        }
        // Every parameter token has its top bit set, an instruction token and
        // the end token do not; a comment is skipped by its length.
        let highestConstant = -1;
        /** @type {Set<number>} */
        const inputs = new Set();
        for (let at = (code >>> 0) + 4, count = 0; count < SHADER_TOKEN_CAP; at += 4, count++)
        {
            const token = fields.readU32(at) >>> 0;
            if (token === SHADER_END)
            {
                break;
            }
            if ((token & 0xffff) === SHADER_COMMENT && (token & 0x80000000) === 0)
            {
                at += (token >>> 16 & 0x7fff) * 4;
                continue;
            }
            if ((token & 0x80000000) === 0)
            {
                continue;
            }
            const type = (token >>> 28 & 7) | (token >>> 8 & 0x18);
            if (type === REGISTER_INPUT)
            {
                inputs.add(token & 0x7ff);
            }
            else if (type === REGISTER_CONSTANT)
            {
                highestConstant = Math.max(highestConstant, token & 0x7ff);
            }
        }
        if ((caps >>> 0) !== 0 && kind.capsConstants !== undefined
            && highestConstant >= fields.readU32(wholeAddress(caps) + kind.capsConstants))
        {
            return 'The shader uses more constants than the device has.';
        }
        if ((declaration >>> 0) !== 0)
        {
            /** @type {Set<number>} */
            const declared = new Set();
            for (let at = declaration >>> 0, count = 0; count < SHADER_TOKEN_CAP; at += 4, count++)
            {
                const token = fields.readU32(at) >>> 0;
                if (token === DECLARATION_END)
                {
                    break;
                }
                // D3DVSD_REG: a stream datum that is not a skip.
                if ((token >>> 29) === 2 && (token & 0x10000000) === 0)
                {
                    declared.add(token & 0x1f);
                }
            }
            if ([...inputs].some(register=>!declared.has(register)))
            {
                return 'The shader reads an input its declaration does not map.';
            }
        }
        return null;
    };

    /**
     * The answer of either Validate call. The messages are a string of the
     * process heap, which the program frees: empty unless the shader is
     * invalid and they were asked for.
     *
     * @param {string | null} fault @param {number} errorReturn @param {number} errors
     */
    const validated = (fault, errorReturn, errors)=>{
        if ((errors >>> 0) !== 0)
        {
            const text = fault !== null && errorReturn !== 0 ? fault : '';
            const block = processHeapAllocate?.(text.length + 1) ?? 0;
            if (block !== 0)
            {
                memory.writeMemory(block,
                    Uint8Array.from([...text].map(c=>c.charCodeAt(0)).concat(0)));
            }
            memory.guest.setPtr(wholeAddress(errors), block);
        }
        return fault === null ? S_OK : E_FAIL;
    };
    /** @param {string} library */
    const has = library=>!only || only.includes(library);
    /**
     * What `make` builds, made when first asked for - a process that never
     * calls a library of these never makes its seam - and when the bottle has
     * `library`; null otherwise, typed as built because every handler that
     * reaches it leaves with the library. `made` answers it only when made,
     * for a report that must not make one.
     *
     * @template T
     * @param {string | string[]} library  or any of these
     * @param {() => T} make
     * @returns {(() => T) & { made: () => T | null }}
     */
    function built(library, make){
        const there = Array.isArray(library) ? library.some(has) : has(library);
        /** @type {T | null} */
        let value = null;
        let done = false;
        const get = ()=>{
            if (!done)
            {
                done = true;
                value = there ? make() : null;
            }
            return /** @type {T} */ (value);
        };
        return Object.assign(get, { made: ()=>value });
    }
    // Without guest code, Direct3D 8 and 9 keep no block, ring or getters in
    // the guest: every call is a trap, which is what a regression in them is
    // told apart by.
    const guestAllocate = guestCode ? allocate : undefined;
    const guestAllocateCode = guestCode ? allocateCode : undefined;
    // A full-screen device's windows, Direct3D 8's and 9's alike.
    const focus = user32 && procedure
        ? createFocusWindows({ user32, procedure, cover, states: DEVICE_STATE, currentThread,
            answering })
        : null;
    // The desktop follows the last picture shown through any graphics API.
    const { shownIn, read: presentedWindow, clear: windowRepainted } = createPresentedWindow();
    // Where SetPrivateData keeps the bytes it is given: the process heap.
    const privateHeap = allocate && free ? { allocate, free } : undefined;
    const d3d8 = built('D3D8.dll', ()=>createDirect3D8Seam({
        publisher, memory, screen, allocate: guestAllocate, allocateCode: guestAllocateCode,
        privateHeap,
        traps: new Set(guestTraps), divergence, cursor, placeCursor, cursorAt, resolution,
        ringBytes,
        windowClientSize, windowExists, windowShown, shownIn, now, waitUntil, presented, refresh,
        phases,
        focus, callGuest,
        currentThread, card: graphics.card(),
    }));
    const d3d9 = built('D3D9.dll', ()=>createDirect3D9Seam({
        publisher, memory, screen, divergence, cursor, placeCursor, cursorAt, resolution,
        privateHeap,
        windowClientSize, windowShown, shownIn, gdi, now,
        devicePublished: pointer=>vtableDecoy(pointer),
        focus, callGuest, currentThread,
        waitUntil, presented, refresh, phases, allocate: guestCode9 ? allocate : undefined,
        allocateCode: guestCode9 ? allocateCode : undefined,
        traps: new Set(guestTraps), ringBytes, pointerSize, floatResult,
        card: graphics.card(),
    }));
    // Direct3D 10 and 11 are one seam over one device, and DXGI is theirs.
    const d3d10 = built(DXGI_LIBRARIES, ()=>createDirect3D10Seam({
        publisher, memory, allocate, free, screen, resolution, gdi, callGuest, currentThread,
        // The device's command ring, with guest code of the process's width.
        ringAllocate: guestCode9 ? allocate : undefined,
        allocateCode: guestCode9 ? allocateCode : undefined, traps: new Set(guestTraps), ringBytes,
        floatResult,
        pointerSize,
        card: graphics.card(),
        events,
        sharedHandles,
        shownIn,
        root: (/** @type {any} */ factoryOptions)=>graphics.create('d3d10', { factoryOptions }),
        divergence,
        // A back buffer asked for at zero takes the window's client area; the
        // display stands in only for a window this layer cannot measure.
        factoryOptions: { windowClientSize: window=>windowClientSize?.(window) ?? screen() },
    }));
    const vulkan = built('vulkan-1.dll',
        ()=>createVulkanSeam({ graphics, guest: memory.guest, divergence, resolution,
            shownIn }));
    const d3d7 = built('DDRAW.dll', ()=>createDirect3D7Seam({
        publisher, memory, render, callGuest, currentThread, scratch, divergence,
        allocate: guestAllocate, allocateCode: guestAllocateCode, traps: new Set(guestTraps),
        ringBytes,
    }));
    const d3dLegacy = built('DDRAW.dll', ()=>createLegacyDirect3DSeam({
        publisher, memory, d3d7: d3d7().shared, callGuest, currentThread, scratch,
        // A first-generation device is asked of a surface, whose object the
        // DirectDraw seam knows; that seam is made next, beside these tables.
        ownerOf: surface=>ddraw().ownerOf(surface),
        copyRect: /** @type {import('../d3d7/legacy.js').CopyRect} */ (
            (from, to, rect)=>ddraw().copyRect(from, to, rect)),
    }));
    const ddraw = built('DDRAW.dll', ()=>createDirectDrawSeam({
        publisher, memory, screen, gdi, present, flipQueued, callGuest, currentThread, scratch,
        scratches, privateHeap,
        aroundCall: call=>d3d7().aroundDevices(call),
        now, schedule, refresh,
        extraInterfaces: [d3d7().interface, ...d3dLegacy().interfaces],
        extraSurfaceInterfaces: d3dLegacy().surfaceInterfaces,
        card: graphics.card(),
        divergence,
        gamma,
        deactivated,
        deactivations,
        resolution,
        windowClient,
        user32,
        focus,
        procedure,
        answering,
    }));

    /** What a program has actually asked us to make, for a report. */
    /** @type {string[]} */
    const created = [];

    /** How deep the profiler events D3DPERF_BeginEvent opened are nested. */
    let perfLevel = 0;

    /**
     * A DirectDraw object of one generation, published as that generation.
     *
     * @param {1 | 2 | 4 | 7} version
     * @param {number} out
     * @param {number} [guid]  The device named: DDCREATE_EMULATIONONLY makes
     *        an object with no hardware, DDCREATE_HARDWAREONLY one with no
     *        emulation; any other is the one display there is.
     */
    const createDirectDrawInto = (version, out, guid = 0)=>{
        if (out === 0)
        {
            return DDERR_INVALIDPARAMS;
        }
        const object = graphics.create('ddraw',
            ddraw().rootOptions(version, (guid >>> 0) === DDCREATE_EMULATIONONLY,
                (guid >>> 0) === DDCREATE_HARDWAREONLY));
        if (!object)
        {
            memory.guest.setPtr(wholeAddress(out), 0);
            return E_OUTOFMEMORY;
        }
        created.push('ddraw');
        memory.guest.setPtr(wholeAddress(out), ddraw().publishRoot(object, version));
        return DD_OK;
    };

    /**
     * OPENGL32's table, forwarding into a runtime that is not built until a
     * program calls one of these.
     *
     * Every export is bound, including the ones nothing implements yet: these
     * are stdcall, so an unbound name gets a stub that cleans the wrong number
     * of bytes off the caller's stack and the program dies far from the call.
     * The sizes come from `ARGUMENT_WORDS`, which is the one place they are
     * written down.
     */
    /** @type {any} */
    let opengl = null;
    const openglRuntime = ()=>{
        if (!opengl)
        {
            opengl = graphics.create('opengl', { scratch, present, exportAddress, divergence });
            created.push('opengl');
        }
        return opengl;
    };

    const openglTable = ()=>{
    /** @type {Record<string, any>} */
        const openglEntries = {};
        for (const [words, names] of Object.entries(ARGUMENT_WORDS))
        {
            for (const name of names)
            {
            // Resolved at the first call, not looked up by name on every one:
            // the runtime's table is fixed once it is built.
            /** @type {((args: number[]) => number) | null} */
                let resolved = null;
                openglEntries[name] = {
                    argBytes: Number(words) * 4,
                    // Where a 64-bit caller's arguments are, and which are addresses.
                    ...argumentShape(name),
                    // GL reports through glGetError and touches nothing of
                    // Win32's; only the wgl half of this library is a Windows
                    // API and may set the thread's last error.
                    ...(name.startsWith('gl') ? { lastError: false } : {}),
                    /** @param {number[]} args */
                    handler: args=>(resolved ??= openglRuntime().table[name].handler)(args),
                };
            }
        }
        // The calls the command ring carries are routines that write them into
        // the ring of the calling thread's context (`opengl/commands.js`),
        // falling back on the same handler when it has none or no room. They run
        // unbroken: another thread's entry into the host may read what they write.
        for (const [name, shape] of Object.entries(GL_COMMANDS.COMMANDS))
        {
            const entry = openglEntries[name];
            Object.assign(entry, {
                unbroken: true,
                /** @param {import('../../win32/msvcrt/guest-code.js').CodeBuilder} builder */
                code: builder=>{
                    const trap = builder.register({ convention: 'stdcall',
                        argBytes: argBytesOf(entry),
                        lastError: false, handler: entry.handler });
                    const code = commandCode(0, 0,
                        { ...shape, slot: GL_COMMANDS.commandSlot(name), thread: true });
                    builder.jump(code.length - 4, trap);
                    return code;
                },
            });
        }
        return openglEntries;
    };

    /** IDirect3D9* Direct3DCreate9(UINT SDKVersion) */
    const d3d9Create = ()=>{
        const root = graphics.create('d3d9');
        if (!root)
        {
            return 0;
        }
        created.push('d3d9');
        return d3d9().publishRoot(root);
    };
    /**
     * A device's vtable copied into the table the store in `Direct3DCreate9`'s
     * code names: a program may find the device's table by searching d3d9.dll
     * for the instructions its constructor stores it with, and take a method
     * from there (Wine's d3d9 test_device_vtbl_initialization_assembly_hook:
     * Battle for Middle-earth's online lobby hooks Present). The table is data,
     * written as devices are made; the code is not written into.
     *
     * @param {number} pointer  The device's interface pointer.
     */
    const vtableDecoy = pointer=>{
        const at = moduleExportAddress?.('D3D9.dll', DEVICE_VTABLE_COPY) ?? 0;
        if (at !== 0 && pointer !== 0)
        {
            memory.guest.copy(at, fields.readU32(pointer), DEVICE_VTABLE_WORDS * 4);
        }
    };

    // What makes each library: a library is made when the module is placed
    // or its table is first read, so a process that never loads OpenGL never
    // makes its 1,400 entries, nor a Direct3D seam it never calls.
    /** @type {Record<string, () => any>} */
    const makers = {
        'OPENGL32.dll': openglTable,

        // After OPENGL32, so that where its exports are placed is known when
        // GLU32's code, which calls them, is placed.
        'GLU32.dll': ()=>createGlu({
            memory,
            exportAddress,
            withContext: body=>openglRuntime().withContext(body),
            allocate,
            free,
            callGuest,
            currentThread,
            divergence,
            pointerSize,
        }),

        'D3D8.dll': ()=>({
            /**
             * The only entry point in the library, and the odd one out among
             * these: it returns the interface pointer rather than writing it
             * through an out-parameter, and reports failure as null.
             */
            Direct3DCreate8: {
                sig: 'IDirect3D8* Direct3DCreate8(UINT SDKVersion)',
                handler: ()=>{
                    const root = graphics.create('d3d8');
                    if (!root)
                    {
                        return 0;
                    }
                    created.push('d3d8');
                    return d3d8().publishRoot(root);
                },
            },

            /**
             * Judged as `shaderFault` says; an errors pointer is handed a
             * string of the process heap for the program to free.
             */
            ValidateVertexShader: {
                sig: 'HRESULT ValidateVertexShader(const DWORD *code, const DWORD *declaration, '
                    + 'const D3DCAPS8 *caps, BOOL errorReturn, char **errors)',
                /** @param {number[]} args */
                handler: ([code, declaration, caps, errorReturn, errors])=>validated(
                    shaderFault(code, caps, declaration, {
                        versions: VERTEX_SHADER_VERSIONS,
                        capsVersion: D3DCAPS8.VertexShaderVersion,
                        capsConstants: D3DCAPS8.MaxVertexShaderConst,
                    }), errorReturn, errors),
            },

            /**
             * No code at all is refused with no string: unlike the vertex
             * shader's, the errors pointer is left as it was (Wine's d3d8
             * test_validate_ps).
             */
            ValidatePixelShader: {
                sig: 'HRESULT ValidatePixelShader(const DWORD *code, const D3DCAPS8 *caps, '
                    + 'BOOL errorReturn, char **errors)',
                /** @param {number[]} args */
                handler: ([code, caps, errorReturn, errors])=>((code >>> 0) === 0
                    ? E_FAIL
                    : validated(
                        shaderFault(code, caps, 0, {
                            versions: PIXEL_SHADER_VERSIONS,
                            capsVersion: D3DCAPS8.PixelShaderVersion,
                        }), errorReturn, errors)),
            },

            /**
             * Silences the debug runtime's output; the retail runtime exports
             * it as a call that does nothing, and nothing here prints.
             */
            DebugSetMute: { sig: 'void DebugSetMute(void)', handler: ()=>0 },
        }),

        'D3D9.dll': ()=>({
            Direct3DCreate9: {
                sig: 'IDirect3D9* Direct3DCreate9(UINT SDKVersion)',
                handler: d3d9Create,
                // A jump to the handler, and after it, never run, the
                // sequence d3d9's device constructor stores its vtable with,
                // naming the copy of one (`vtableDecoy`).
                /** @param {import('../../win32/msvcrt/guest-code.js').CodeBuilder} builder */
                code: builder=>{
                    const trap = builder.register({ convention: 'stdcall', argBytes: 4,
                        lastError: false, handler: d3d9Create });
                    builder.jump(1, trap);
                    return Uint8Array.of(0xe9, 0, 0, 0, 0, ...VTABLE_STORE);
                },
                pointers: [{ at: 5 + 2, to: DEVICE_VTABLE_COPY }],
            },
            // The device's vtable as the store above names it, filled in as
            // devices are made.
            [DEVICE_VTABLE_COPY]: { data: ()=>new Uint8Array(DEVICE_VTABLE_WORDS * 4) },

            /**
             * The validator a shader assembler drives a token stream through
             * (`createShaderValidator`). Windows names no interface identifier
             * for it, so nothing can query its way to it.
             */
            Direct3DShaderValidatorCreate9: {
                sig: 'IDirect3DShaderValidator9 *Direct3DShaderValidatorCreate9(void)',
                handler: ()=>{
                    const validator = createShaderValidator({ memory, callGuest, currentThread,
                        allocate: processHeapAllocate });
                    /** @param {'Begin' | 'Instruction' | 'End'} name */
                    const method = name=>(/** @type {any} */ _, /** @type {number[]} */ args)=>
                        validator[name](args);
                    return publishInterface(createComObject(SHADER_VALIDATOR, {
                        interfaces: [{
                            id: SHADER_VALIDATOR,
                            methods: [
                                { sig: 'HRESULT Begin(FARPROC callback, void *context,'
                                    + ' DWORD_PTR reserved)', name: 'Begin',
                                invoke: method('Begin') },
                                { sig: 'HRESULT Instruction(const char *file, int line,'
                                    + ' const DWORD *tokens, UINT count)', name: 'Instruction',
                                invoke: method('Instruction') },
                                { sig: 'HRESULT End(void)', name: 'End', invoke: method('End') },
                            ],
                        }],
                    }), SHADER_VALIDATOR);
                },
            },

            /**
             * Silences the debug runtime's output, which this build does not
             * print: D3DX asks for it by name around its locks.
             */
            DebugSetMute: { sig: 'void DebugSetMute(void)', handler: ()=>0 },

            /**
             * The profiler's nested events, which a program built with PIX
             * markers imports and calls whether a profiler is attached or not:
             * BeginEvent answers the zero-based level the event starts at,
             * EndEvent the level it ends, negative for one never begun.
             */
            D3DPERF_BeginEvent: {
                sig: 'int D3DPERF_BeginEvent(D3DCOLOR col, LPCWSTR wszName)',
                handler: ()=>perfLevel++,
            },
            D3DPERF_EndEvent: {
                sig: 'int D3DPERF_EndEvent(void)',
                handler: ()=>(perfLevel > 0 ? --perfLevel : -1),
            },

            /** No profiler is attached, and none asks for a frame again. */
            D3DPERF_GetStatus: { sig: 'DWORD D3DPERF_GetStatus(void)', handler: ()=>0 },
            D3DPERF_QueryRepeatFrame: {
                sig: 'BOOL D3DPERF_QueryRepeatFrame(void)',
                handler: ()=>0,
            },
            D3DPERF_SetMarker: {
                sig: 'void D3DPERF_SetMarker(D3DCOLOR col, LPCWSTR wszName)',
                handler: ()=>0,
            },
            D3DPERF_SetOptions: { sig: 'void D3DPERF_SetOptions(DWORD dwOptions)', handler: ()=>0 },
            D3DPERF_SetRegion: {
                sig: 'void D3DPERF_SetRegion(D3DCOLOR col, LPCWSTR wszName)',
                handler: ()=>0,
            },

            Direct3DCreate9Ex: {
                sig: 'HRESULT Direct3DCreate9Ex(UINT SDKVersion, IDirect3D9Ex **out)',
                /** @param {number[]} args */
                handler: ([, out])=>{
                    const root = graphics.create('d3d9');
                    if (root)
                    {
                        created.push('d3d9');
                    }
                    return d3d9().publishRootEx(root, out);
                },
            },
        }),

        ...Object.fromEntries(DXGI_LIBRARIES.map(library=>[library,
            ()=>/** @type {Record<string, any>} */ (d3d10().libraries)[library]])),

        'vulkan-1.dll': ()=>vulkan().library,

        'DDRAW.dll': ()=>({
            /**
             * The original entry point hands back the original interface; a
             * program that wants a newer one queries for it, and the counts
             * of the two are then separate, as the object model says.
             */
            DirectDrawCreate: {
                sig: 'HRESULT DirectDrawCreate(GUID*, LPDIRECTDRAW*, IUnknown*)',
                /** @param {number[]} args */
                handler: ([guid, out, outer])=>(outer !== 0
                    ? CLASS_E_NOAGGREGATION
                    : createDirectDrawInto(1, out, guid)),
            },

            /**
             * The identifier the caller passes is which interface it wants, and
             * DirectDraw refuses anything but IDirectDraw7 here -- the whole
             * point of the Ex form is that it is the modern one.
             */
            DirectDrawCreateEx: {
                sig: 'HRESULT DirectDrawCreateEx(GUID*, LPVOID*, REFIID, IUnknown*)',
                /** @param {number[]} args */
                handler: ([guid, out, riid, outer])=>{
                    if (outer !== 0)
                    {
                        return CLASS_E_NOAGGREGATION;
                    }
                    if (riid === 0 || readGuid(memory.guest, riid) !== IID_IDirectDraw7)
                    {
                        return DDERR_INVALIDPARAMS;
                    }
                    return createDirectDrawInto(7, out, guid);
                },
            },

            /**
             * HRESULT DirectDrawEnumerateA(LPDDENUMCALLBACKA, LPVOID), its Ex
             * form with flags and a monitor, and the two wide forms. Each
             * calls back into guest code once per device, so the answer is a
             * promise the bridge parks the caller on.
             */
            DirectDrawEnumerateA: {
                sig: 'HRESULT DirectDrawEnumerateA(LPDDENUMCALLBACKA, LPVOID)',
                /** @param {number[]} args */
                handler: ([callback, context])=>ddraw().enumerate.ansi(callback, context),
            },
            DirectDrawEnumerateExA: {
                sig: 'HRESULT DirectDrawEnumerateExA(LPDDENUMCALLBACKEXA, LPVOID, DWORD)',
                /** @param {number[]} args */
                handler: ([callback, context, flags])=>
                    ddraw().enumerate.ansiEx(callback, context, flags),
            },
            DirectDrawEnumerateW: {
                sig: 'HRESULT DirectDrawEnumerateW(LPDDENUMCALLBACKA, LPVOID)',
                /** @param {number[]} args */
                handler: ([callback])=>ddraw().enumerate.wide(callback),
            },
            DirectDrawEnumerateExW: {
                sig: 'HRESULT DirectDrawEnumerateExW(LPDDENUMCALLBACKEXW, LPVOID, DWORD)',
                handler: ()=>ddraw().enumerate.wideEx(),
            },

            DllGetClassObject: {
                sig: 'HRESULT DllGetClassObject(REFCLSID, REFIID, LPVOID *ppv)',
                /** @param {number[]} args */
                handler: ([clsid, riid, out])=>ddraw().classObject(clsid, riid, out,
                    version=>{
                        const root = graphics.create('ddraw', ddraw().rootOptions(version));
                        if (root)
                        {
                            created.push('ddraw');
                        }
                        return root;
                    }),
            },
            GetSurfaceFromDC: {
                sig: 'HRESULT GetSurfaceFromDC(HDC, IDirectDrawSurface **, HDC *)',
                /** @param {number[]} args */
                handler: ([hdc, out, deviceOut])=>ddraw().surfaceFromDc(hdc, out, deviceOut),
            },
            /** HRESULT DllCanUnloadNow(void), which COM asks for. */
            DllCanUnloadNow: { sig: 'HRESULT DllCanUnloadNow(void)', handler: ()=>S_OK },

            /**
             * A clipper with no ddraw object behind it, which the object model
             * allows: one is made on a ddraw object nothing else will see, and
             * takes no reference on it.
             */
            DirectDrawCreateClipper: {
                sig: 'HRESULT DirectDrawCreateClipper(DWORD, LPDIRECTDRAWCLIPPER*, IUnknown*)',
                /** @param {number[]} args */
                handler: ([flags, out, outer])=>{
                    if (out === 0)
                    {
                        return DDERR_INVALIDPARAMS;
                    }
                    const object = graphics.create('ddraw', ddraw().rootOptions(7));
                    const made = object.createClipper(flags >>> 0, { outer: wholeAddress(outer) });
                    if (made.hr !== DD_OK)
                    {
                        return made.hr;
                    }
                    memory.guest.setPtr(wholeAddress(out), publisher.publish(
                        made.clipper, ddraw().interfaces.clipper, IID_IDirectDrawClipper));
                    return DD_OK;
                },
            },
        }),
    };
    // The bottle's libraries alone: one it lacks is absent as a missing file
    // is, and nothing behind it was built. Each is made when first read.
    /** @type {Record<string, Record<string, any>>} */
    const libraries = {};
    for (const [name, make] of Object.entries(makers))
    {
        if (has(name) && !(pointerSize === 8 && LIBRARIES_32.has(name.toLowerCase())))
        {
            const made = built(name, make);
            Object.defineProperty(libraries, name, { enumerable: true, configurable: true,
                get: made });
        }
    }

    return {
        libraries,

        /**
         * The half of OpenGL that gdi32 owns the entry points for.
         *
         * Through the same memoised runtime the OPENGL32 table uses: on Windows
         * choosing a format through GDI and creating a context through WGL is
         * one negotiation, and a second runtime here would give a program a
         * format from one list and a context from another.
         */
        opengl: has('OPENGL32.dll') ? {
            pixelFormat: {
                size: ()=>openglRuntime().pixelFormat.size(),
                count: ()=>openglRuntime().pixelFormat.count(),
                /** @param {PixelFormatInput} bytes */
                choose: bytes=>openglRuntime().pixelFormat.choose(bytes),
                /** @param {number} index @param {number} bytes */
                describe: (index, bytes)=>openglRuntime().pixelFormat.describe(index, bytes),
                /** @param {number} hdc @param {number} index */
                set: (hdc, index)=>openglRuntime().pixelFormat.set(hdc, index),
                /** @param {number} hdc */
                get: hdc=>openglRuntime().pixelFormat.get(hdc),
            },
            /** @param {number} hdc */
            swapBuffers: hdc=>openglRuntime().swapBuffers(hdc),
            /**
             * A named entry point for a caller already on this side of the
             * boundary (a bundle's site kernel): the handler the trap table
             * binds, on the one runtime, so a kernel's calls land in the
             * same context the program's own do.
             *
             * @param {string} name
             * @returns {((args: number[]) => number) | null}
             */
            entry: name=>openglRuntime().entry(name),
        } : NO_OPENGL,

        /**
         * What a live view reads once a frame of the Direct3D 8 or 9 device that
         * draws on this thread (`figures.js`); null for any other.
         *
         * @returns {import('../figures.js').FrameFigures | null}
         */
        figures: ()=>d3d8.made()?.figures() ?? d3d9.made()?.figures() ?? null,

        /**
         * The Direct3D 8 and 9 devices' and OpenGL contexts' command rings played where they
         * hold `least` bytes or more, between the engine's turns: how many were played.
         *
         * @param {number} least
         */
        drainRings: least=>(d3d8.made()?.drainRings(least) ?? 0)
            + (d3d9.made()?.drainRings(least) ?? 0) + (opengl?.drainRings(least) ?? 0),

        diagnostics(){
            // Each snapshot copies the upload lists and walks every texture.
            const gl = opengl?.diagnostics();
            return {
                created: [...created],
                interfaces: publisher.count(),
                device: d3d8.made()?.diagnostics() ?? d3d9.made()?.diagnostics()
                    ?? d3d7.made()?.diagnostics()
                    ?? (gl ? gl.gpu : null),
                // Every compressed block the program handed OpenGL, as a digest.
                compressedTextures: gl ? gl.compressed : null,
                compressedList: gl ? gl.compressedList : [],
                pixelList: gl ? gl.pixelList : [],
                imageDigests: gl ? gl.images : [],
                keptImages: gl ? gl.kept : [],
                imageTimes: gl ? gl.imageTimes : [],
                // OpenGL calls the command ring carried past the bridge.
                openglCommandCalls: gl ? gl.commandCalls : 0,
                // Of those, the ones of runs in no doubt: played without what the engine knows.
                openglCallsUndoubted: gl ? gl.ringLeft : 0,
                // Client-index draws that named the indices by address.
                openglRingIndices: gl ? gl.ringIndices : null,
                openglDoubts: gl ? gl.doubts : null,
                // Buffer objects' bytes this side asked the worker for, by the call.
                openglStoresAsked: gl ? gl.storesAsked : null,
                // Of the host time OpenGL's entry points took, what playing the
                // ring before each cost and what the calls themselves did.
                openglRingMs: gl ? gl.ringMs : 0,
                openglCallMs: gl ? gl.callMs : 0,
                // What OpenGL's textures hold on this side: their levels' texels
                // and compressed blocks.
                openglHeld: gl ? gl.held : null,
                vulkan: vulkan.made()?.diagnostics() ?? null,
                direct3d10: d3d10.made()?.diagnostics() ?? null,
                // How the Presents of the version that presented were paced.
                presentPacing: [d3d9.made()?.presentPacing(), d3d8.made()?.presentPacing()]
                    .find(pacing=>pacing && pacing.presents > 0) ?? null,
            };
        },

        /**
         * What the guest set without crossing, and how much of it. Flat, so a
         * report prints it beside the crossings it stands in for.
         */
        shadow: ()=>d3d9.made()?.shadow() ?? d3d8.made()?.shadow() ?? null,

        /** The window a full-screen Direct3D 8 or 9 device holds the screen with, or 0. */
        screenHeld: ()=>focus?.screen() ?? 0,
        /**
         * The window the last picture a device showed went into, full screen
         * or not: a DXGI swap chain's, or a Direct3D 8 or 9 device's or chain's.
         */
        presentedWindow,
        shownIn,
        windowRepainted,
    };
}
