/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * XInput, as Windows answers it with no controller plugged in.
 *
 * xinput9_1_0.dll (Vista's) and xinput1_4.dll (Windows 8's) are system
 * libraries rather than part of the DirectX redistributable, so no file of
 * either comes with a program or its DirectX setup, and a program
 * that imports XInputGetState from one has nowhere else to be answered. An
 * import nothing answers stops the process on its first call.
 *
 * What is answered is the truth about this machine. With no pad on the page
 * every slot is empty. With one, slot 0 holds it: the page's gamepad, in the
 * browser's "standard" mapping, kept by the router and read here at each call.
 * Each call checks its arguments first, as Wine's xinput tests show Windows
 * does: a user index past the four, or a null structure, is
 * ERROR_BAD_ARGUMENTS whether or not anything is connected. A slot with no
 * pad is ERROR_DEVICE_NOT_CONNECTED, with the caller's structure left as it
 * was -- the answer every program is written to take, since it is what a
 * player without a pad gets.
 *
 * The standard mapping becomes XINPUT_GAMEPAD like this: buttons 0-3 are
 * A, B, X, Y; 4 and 5 the shoulders; 6 and 7 the triggers, analog and read as
 * 0-255 (their digital press is not a button of its own, as on an Xbox pad);
 * 8 and 9 BACK and START; 10 and 11 the stick clicks; 12-15 the dpad; 16 the
 * guide button, which only XInputGetStateEx reports. Axes 0-3 are the left
 * and right sticks, -32768..32767 with Y turned up, as XInput has it where
 * the browser has it pointing down. dwPacketNumber rises whenever what a
 * program would read has changed since its last look.
 *
 * The two libraries export different sets, and each is given its own: 9.1.0
 * has no XInputEnable, keystrokes or battery, and 1.4 dropped
 * XInputGetDSoundAudioDeviceGuids (both per Wine's .spec files, which its
 * tests hold to on Windows).
 *
 * xinput1_3.dll is the DirectX redistributable's, put in system32 by the
 * DirectX setup a game runs; this engine answers that setup itself, so the
 * library it would have installed is answered here as well.
 */

/**
 * The numbers xinput1_4.dll exports by, per Wine's xinput1_4.spec. A program
 * takes the undocumented pair -- XInputGetStateEx, which reports the guide
 * button, at 100 and XInputGetCapabilitiesEx at 108 -- with GetProcAddress on
 * the ordinal, as Wine's xinput tests do where the name is absent, so a number
 * assigned here instead would bind that call to some other function. 9.1.0's
 * .spec pins none.
 */
const XINPUT1_4_ORDINALS = Object.freeze({
    2: 'XInputGetState',
    3: 'XInputSetState',
    4: 'XInputGetCapabilities',
    5: 'XInputEnable',
    7: 'XInputGetBatteryInformation',
    8: 'XInputGetKeystroke',
    10: 'XInputGetAudioDeviceIds',
    100: 'XInputGetStateEx',
    108: 'XInputGetCapabilitiesEx',
});

/** The numbers xinput1_3.dll exports by, per Wine's xinput1_3.spec. */
const XINPUT1_3_ORDINALS = Object.freeze({
    2: 'XInputGetState',
    3: 'XInputSetState',
    4: 'XInputGetCapabilities',
    5: 'XInputEnable',
    6: 'XInputGetDSoundAudioDeviceGuids',
    7: 'XInputGetBatteryInformation',
    8: 'XInputGetKeystroke',
    100: 'XInputGetStateEx',
});

const ERROR_BAD_ARGUMENTS = 160;
const ERROR_DEVICE_NOT_CONNECTED = 1167;

/** The four user slots, and the "any of them" GetKeystroke also takes. */
const XUSER_MAX_COUNT = 4;
const XUSER_INDEX_ANY = 0xff;
const XINPUT_FLAG_GAMEPAD = 0x00000001;

/**
 * @typedef {{ argBytes: number, handler: (args: number[]) => number }} Export
 */

/** What the router knows of the pad, in the browser's standard mapping. */
/** @typedef {{ connected: boolean, axes: number[], buttons: number[], values: number[] }} PadState */

const BUTTON_BITS = Object.freeze({
    0: 0x1000, 1: 0x2000, 2: 0x4000, 3: 0x8000, // A B X Y
    4: 0x0100, 5: 0x0200, // LB RB
    8: 0x0020, 9: 0x0010, // BACK START
    10: 0x0040, 11: 0x0080, // thumbs
    12: 0x0001, 13: 0x0002, 14: 0x0004, 15: 0x0008, // dpad up down left right
});
const GUIDE_BIT = 0x0400;
const ERROR_EMPTY = 4306;

/** @param {number} value  A stick axis, -1..1, as XInput's signed 16 bits. */
const stick = value=>Math.max(-32768,
    Math.min(32767, Math.round(value * (value < 0 ? 32768 : 32767))));

/**
 * XINPUT_GAMEPAD fields for a pad state, in the order they are written.
 *
 * @param {PadState} pad @param {boolean} guide
 */
export function gamepadOf(pad, guide){
    let buttons = 0;
    for (const [index, bit] of Object.entries(BUTTON_BITS))
    {
        if (pad.buttons[/** @type {any} */ (index)])
        {
            buttons |= bit;
        }
    }
    if (guide && pad.buttons[16])
    {
        buttons |= GUIDE_BIT;
    }
    const trigger = (/** @type {number} */ index)=>Math.max(0, Math.min(255,
        Math.round((pad.values[index] ?? (pad.buttons[index] ? 1 : 0)) * 255)));
    return {
        buttons, left: trigger(6), right: trigger(7),
        lx: stick(pad.axes[0] ?? 0), ly: stick(-(pad.axes[1] ?? 0)),
        rx: stick(pad.axes[2] ?? 0), ry: stick(-(pad.axes[3] ?? 0)),
    };
}

/**
 * The XInput libraries.
 *
 * @param {{ pad?: () => PadState, write?: (address: number, bytes: Uint8Array) => void }} [deps]
 *        The page's pad, and where a structure is written in guest memory.
 * @returns {{ libraries: Record<string, Record<string, Export>>,
 *             ordinals: Record<string, Readonly<Record<number, string>>>,
 *             diagnostics: () => { asked: number, enabled: boolean,
 *                 connected: boolean, packet: number } }}
 */
export function createXInput(deps = {}){
    const readPad = deps.pad ?? (()=>({ connected: false, axes: [], buttons: [], values: [] }));
    const write = deps.write ?? (()=>{});
    /** What a program last saw, to number the changes. */
    let lastSeen = '';
    let packet = 0;

    /** How often a program asked about a pad, so a run can say it looked. */
    let asked = 0;
    /** XInputEnable's last word; with nothing connected it changes no answer. */
    let enabled = true;

    /**
     * The one answer for a slot: bad arguments, or no pad there.
     *
     * @param {number} index @param {boolean} valid  Whether the rest of the
     *        arguments are ones Windows accepts.
     */
    const slot = (index, valid)=>{
        asked++;
        if ((index >>> 0) >= XUSER_MAX_COUNT || !valid)
        {
            return ERROR_BAD_ARGUMENTS;
        }
        return index === 0 && readPad().connected ? 0 : ERROR_DEVICE_NOT_CONNECTED;
    };

    /**
     * Writes XINPUT_STATE for slot 0 when it holds a pad.
     *
     * @param {number} index @param {number} address @param {boolean} guide
     */
    const state = (index, address, guide)=>{
        const code = slot(index, given(address));
        if (code !== 0)
        {
            return code;
        }
        const pad = readPad();
        const gamepad = gamepadOf(pad, guide);
        const live = enabled ? gamepad
            : { buttons: 0, left: 0, right: 0, lx: 0, ly: 0, rx: 0, ry: 0 };
        const key = JSON.stringify(live);
        if (key !== lastSeen)
        {
            lastSeen = key;
            packet = (packet + 1) >>> 0;
        }
        const bytes = new Uint8Array(16);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, packet, true);
        view.setUint16(4, live.buttons, true);
        bytes[6] = live.left;
        bytes[7] = live.right;
        view.setInt16(8, live.lx, true);
        view.setInt16(10, live.ly, true);
        view.setInt16(12, live.rx, true);
        view.setInt16(14, live.ry, true);
        write(address >>> 0, bytes);
        return 0;
    };

    /**
     * XINPUT_CAPABILITIES: a wired gamepad that has every control and
     * reports every one at full range. `extended` adds the ids of the
     * XINPUT_CAPABILITIES_EX tail.
     *
     * @param {number} index @param {number} flags @param {number} out @param {boolean} extended
     */
    const capabilities = (index, flags, out, extended)=>{
        const code = slot(index, ((flags >>> 0) & ~XINPUT_FLAG_GAMEPAD) === 0 && given(out));
        if (code !== 0)
        {
            return code;
        }
        const bytes = new Uint8Array(extended ? 32 : 20);
        const view = new DataView(bytes.buffer);
        bytes[0] = 1; // XINPUT_DEVTYPE_GAMEPAD
        bytes[1] = 1; // XINPUT_DEVSUBTYPE_GAMEPAD
        view.setUint16(4, 0xf3ff, true); // every button but the guide
        bytes[6] = 255;
        bytes[7] = 255;
        for (const offset of [8, 10, 12, 14])
        {
            view.setInt16(offset, -64, true); // the stick bits Windows reports as used
        }
        if (extended)
        {
            // The generic wired pad's ids, which the pad is presented as.
            view.setUint16(20, 0x045e, true);
            view.setUint16(22, 0x028e, true);
        }
        write(out >>> 0, bytes);
        return 0;
    };

    /** @param {number} pointer */
    const given = pointer=>(pointer >>> 0) !== 0;

    /** DWORD XInputGetState(DWORD, XINPUT_STATE*) */
    const XInputGetState = {
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([index, address])=>state(index, address, false),
    };
    /** DWORD XInputGetStateEx(DWORD, XINPUT_STATE*): GetState with the guide button. */
    const XInputGetStateEx = {
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([index, address])=>state(index, address, true),
    };
    /** DWORD XInputSetState(DWORD, XINPUT_VIBRATION*) */
    const XInputSetState = {
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([index, vibration])=>slot(index, given(vibration)),
    };
    /**
     * DWORD XInputGetCapabilities(DWORD, DWORD flags, XINPUT_CAPABILITIES*)
     *
     * Zero or XINPUT_FLAG_GAMEPAD are the only flags there are.
     */
    const XInputGetCapabilities = {
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([index, flags, address])=>capabilities(index, flags, address, false),
    };

    /** DWORD XInputGetDSoundAudioDeviceGuids(DWORD, GUID* render, GUID* capture) */
    const XInputGetDSoundAudioDeviceGuids = {
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([index, render, capture])=>slot(index,
            given(render) && given(capture)),
    };
    /** void XInputEnable(BOOL) */
    const XInputEnable = {
        argBytes: 4,
        /** @param {number[]} args */
        handler: ([enable])=>{
            enabled = enable !== 0;
            return 0;
        },
    };
    /** DWORD XInputGetBatteryInformation(DWORD, BYTE, XINPUT_BATTERY_INFORMATION*) */
    const XInputGetBatteryInformation = {
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([index, , information])=>{
            const code = slot(index, given(information));
            if (code === 0)
            {
                // BATTERY_TYPE_WIRED, level full: a page gets no battery reading.
                write(information >>> 0, Uint8Array.of(1, 3));
            }
            return code;
        },
    };
    /**
     * DWORD XInputGetKeystroke(DWORD, DWORD reserved, XINPUT_KEYSTROKE*)
     *
     * The one call that may ask about every slot at once, and
     * with none of them holding a pad the answer is the same.
     */
    const XInputGetKeystroke = {
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([index, , keystroke])=>{
            const code = slot((index >>> 0) === XUSER_INDEX_ANY ? 0 : index, given(keystroke));
            // A pad is there but no keystroke queue is kept: nothing is waiting.
            return code === 0 ? ERROR_EMPTY : code;
        },
    };

    return {
        libraries: {
            'XINPUT9_1_0.dll': {
                XInputGetState,
                XInputSetState,
                XInputGetCapabilities,
                XInputGetDSoundAudioDeviceGuids,
            },
            // The DirectX redistributable's, which its setup puts in system32;
            // that setup is answered here, so its library is too.
            'XINPUT1_3.dll': {
                XInputGetState,
                XInputSetState,
                XInputGetCapabilities,
                XInputEnable,
                XInputGetDSoundAudioDeviceGuids,
                XInputGetBatteryInformation,
                XInputGetKeystroke,
                XInputGetStateEx,
            },
            'XINPUT1_4.dll': {
                XInputGetState,
                XInputSetState,
                XInputGetCapabilities,
                XInputEnable,
                XInputGetBatteryInformation,
                XInputGetKeystroke,
                XInputGetStateEx,
                /** DWORD XInputGetCapabilitiesEx(DWORD, DWORD, DWORD, XINPUT_CAPABILITIES_EX*) */
                XInputGetCapabilitiesEx: {
                    argBytes: 16,
                    /** @param {number[]} args */
                    handler: ([, index, flags, address])=>capabilities(index, flags, address, true),
                },
                /**
                 * DWORD XInputGetAudioDeviceIds(DWORD, LPWSTR, UINT*, LPWSTR, UINT*)
                 *
                 * A headset is found through the pad it is plugged into, and
                 * there is none.
                 */
                XInputGetAudioDeviceIds: {
                    argBytes: 20,
                    /** @param {number[]} args */
                    handler: ([index])=>slot(index, true),
                },
            },
        },
        ordinals: { 'XINPUT1_3.dll': XINPUT1_3_ORDINALS, 'XINPUT1_4.dll': XINPUT1_4_ORDINALS },
        diagnostics: ()=>({ asked, enabled, connected: readPad().connected, packet }),
    };
}
