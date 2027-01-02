/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The libraries of DirectDraw and of Direct3D up to 9, with the seams behind them:
 * one part of the drawing APIs' code (`api-code.js`), brought when a program loads one.
 * The COM entry points are thin by design. Each makes one object and publishes one
 * interface; everything a program does afterwards goes through the vtable.
 */

import { createComObject } from '../../win32/ole32/objects.js';
import { createDirect3D8Seam } from './d3d8.js';
import { createDirect3D9Seam } from './d3d9.js';
import { createDirectDrawSeam } from './ddraw.js';
import { readGuid } from '../../../system/guid.js';
import { createDirect3D7Seam } from './d3d7.js';
import { createLegacyDirect3DSeam } from './d3dlegacy.js';
import { IID_IDirectDraw7, IID_IDirectDrawClipper } from './iids.js';
import { createFields, D3DCAPS8 } from './structs.js';
import { createShaderValidator } from './shader-validator.js';
import { createFocusWindows } from './focus.js';
import { createRingNames } from './ring-names.js';
import { DEVICE_STATE } from '../d3d9/device.js';
import { wholeAddress } from '../../../system/address.js';
import { once } from '../../../system/once.js';

const DD_OK = 0;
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

/** @param {import('./library-services.js').LibraryServices} services */
export function createDirect3DLibraries(services){
    const { graphics, memory, publisher, publishInterface, screen, gdi, present, flipQueued,
        callGuest, moduleExportAddress, processHeapAllocate, currentThread, scratch, scratches,
        render, allocate, free, allocateCode, divergence, cursor, placeCursor, cursorAt, resolution,
        windowClientSize, windowExists, windowShown, windowClient, gamma, deactivated,
        deactivations, now, waitUntil, presented, refresh, onModeSet, phases, ringBytes, guestTraps,
        lockTouches,
        pointerSize, floatResult, user32, procedure, answering, cover, schedule, guestCode,
        guestCode9, privateHeap, shownIn, created, namesRoom } = services;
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
    /** One table for them all: a pointer is one object's whichever version's device names it. */
    const ringNames = createRingNames({ publisher, room: namesRoom });
    const d3d8 = once(()=>createDirect3D8Seam({
        publisher, ringNames, memory, screen, allocate: guestAllocate, free,
        allocateCode: guestAllocateCode,
        privateHeap,
        lockTouches,
        traps: new Set(guestTraps), divergence, cursor, placeCursor, cursorAt, resolution,
        ringBytes,
        windowClientSize, windowExists, windowShown, shownIn, now, waitUntil, presented, refresh,
        onModeSet, phases,
        focus, callGuest,
        currentThread, card: graphics.card(),
    }));
    const d3d9 = once(()=>createDirect3D9Seam({
        publisher, ringNames, memory, screen, divergence, cursor, placeCursor, cursorAt, resolution,
        privateHeap,
        windowClientSize, windowShown, shownIn, gdi, now,
        devicePublished: pointer=>vtableDecoy(pointer),
        focus, callGuest, currentThread,
        waitUntil, presented, refresh, onModeSet, phases,
        allocate: guestCode9 ? allocate : undefined, free,
        allocateCode: guestCode9 ? allocateCode : undefined,
        lockTouches,
        traps: new Set(guestTraps), ringBytes, pointerSize, floatResult,
        card: graphics.card(),
    }));
    const d3d7 = once(()=>createDirect3D7Seam({
        publisher, ringNames, memory, render, callGuest, currentThread, scratch, divergence,
        allocate: guestAllocate, free, allocateCode: guestAllocateCode, traps: new Set(guestTraps),
        ringBytes,
    }));
    const d3dLegacy = once(()=>createLegacyDirect3DSeam({
        publisher, memory, d3d7: d3d7().shared, callGuest, currentThread, scratch,
        // A first-generation device is asked of a surface, whose object the
        // DirectDraw seam knows; that seam is made next, beside these tables.
        ownerOf: surface=>ddraw().ownerOf(surface),
        copyRect: /** @type {import('../d3d7/legacy.js').CopyRect} */ (
            (from, to, rect)=>ddraw().copyRect(from, to, rect)),
    }));
    const ddraw = once(()=>createDirectDrawSeam({
        publisher, memory, screen, gdi, present, flipQueued, callGuest, currentThread, scratch,
        scratches, privateHeap,
        aroundCall: (call, target, args)=>d3d7().aroundDevices(call, target, args),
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

    return {
        /** What makes each library. @type {Record<string, () => Record<string, any>>} */
        libraries: {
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
                    sig: 'HRESULT ValidateVertexShader(const DWORD *code, '
                        + 'const DWORD *declaration, const D3DCAPS8 *caps, BOOL errorReturn, '
                        + 'char **errors)',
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
                                    { sig: 'HRESULT End(void)', name: 'End',
                                        invoke: method('End') },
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
                D3DPERF_SetOptions: {
                    sig: 'void D3DPERF_SetOptions(DWORD dwOptions)',
                    handler: ()=>0,
                },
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
                        const made = object.createClipper(flags >>> 0,
                            { outer: wholeAddress(outer) });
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
        },
        figures: ()=>d3d8.made()?.figures() ?? d3d9.made()?.figures() ?? null,
        /** @param {number} least */
        drainRings: least=>(d3d8.made()?.drainRings(least) ?? 0)
            + (d3d9.made()?.drainRings(least) ?? 0),
        device: ()=>d3d8.made()?.diagnostics() ?? d3d9.made()?.diagnostics()
            ?? d3d7.made()?.diagnostics() ?? null,
        // How the Presents of the version that presented were paced.
        presentPacing: ()=>[d3d9.made()?.presentPacing(), d3d8.made()?.presentPacing()]
            .find(pacing=>pacing && pacing.presents > 0) ?? null,
        shadow: ()=>d3d9.made()?.shadow() ?? d3d8.made()?.shadow() ?? null,
        screenHeld: ()=>focus?.screen() ?? 0,
        /** How the objects the command rings named were found. */
        ringNames: ringNames.told,
    };
}
