/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the parts of the drawing APIs' code make their libraries with: the caller's
 * services, their defaults, and what the parts share.
 */

import { createCountCells, createPublisher } from './com.js';
import { refreshOf } from '../../win32/user32/display.js';

/** @typedef {ReturnType<typeof sharedServices>} LibraryServices */

/**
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
 * @param {(listener: () => void) => void} [deps.onModeSet]  Has it told as the
 *     display's mode is set.
 *        The display's rate, in hertz: what its raster and a beat-synced
 *        Present run at and its current mode reports. REFRESH_HZ when none
 *        is given.
 * @param {() => void} [deps.presented]  Told of every frame a Direct3D 8 or 9 device presents.
 * @param {(deadline: number, result: number | Promise<number>) => any} [deps.waitUntil]
 *        Stops the calling thread until that time of `now`'s clock, where its
 *        call answers `result`: how a Direct3D 8 or 9 Present waits for the
 *        blank. Absent, a Present answers at once.
 * @param {(ms: number, run: () => void) => void} [deps.schedule]
 *        How a wait for the vertical blank is woken; a host timer when none is
 *        given.
 * @param {number} [deps.ringBytes]  A device's command ring's size (`shadow.js`).
 * @param {((words: number) => import('../remote/ring-walk.js').WalkRoom) | null} [deps.namesRoom]
 *        Room in the run's memory for what a ring names (`ring-names.js`); each record's objects
 *        are looked up one by one without it.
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
 * @param {import('./lock-touches.js').Progress | null} [deps.lockTouches]
 *        Has the pages a program touches of a render target it locks counted, for a
 *        report (`lock-touches.js`).
 * @param {{ created: string[], shownIn: import('./present-window.js').ShownIn }} report
 *        What the parts say to a report: each root made, and the window shown in last.
 */
export function sharedServices(deps, report){
    const { memory, publishInterface, unpublishInterface, currentThread, allocate, free, screen,
        guestCode: guestCodeAsked = true, guestTraps = [], pointerSize = 4 } = deps;
    return {
        ...deps,
        ...report,
        now: deps.now ?? (()=>performance.now()),
        refresh: deps.refresh ?? (()=>refreshOf(screen())),
        onModeSet: deps.onModeSet,
        schedule: deps.schedule ?? ((/** @type {number} */ ms, /** @type {() => void} */ run)=>{
            setTimeout(run, ms);
        }),
        guestTraps,
        pointerSize,
        // A 64-bit process runs no i386: of the guest code here Direct3D 9's
        // routines are built for its width, routine by routine
        // (`routines/assemble.js`, `Width`), Direct3D 10 and 11's ring from one
        // source compiled for both (`d3d10-inguest.js`), and the counts
        // (`createVtables`'s x86-64 AddRef and Release); every other routine is a
        // trap there.
        guestCode: guestCodeAsked && pointerSize === 4,
        guestCode9: guestCodeAsked,
        // Where SetPrivateData keeps the bytes it is given: the process heap.
        privateHeap: allocate && free ? { allocate, free } : undefined,
        publisher: deps.publisher ?? createPublisher({
            publishInterface, unpublishInterface, currentThread,
            cells: guestCodeAsked && !guestTraps.includes('counts') && allocate
                && memory?.readU32 && memory.writeU32
                ? createCountCells({ allocate, memory }) : undefined,
        }),
    };
}
