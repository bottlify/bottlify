/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * IDirectInputDevice's GetDeviceData while nothing waits, answered in the guest: a game asks its
 * keyboard and its mouse several times a frame, and nearly always there is nothing. The word after
 * the interface's table leads to the device's row (`device-rows.js`); what the row does not say
 * goes to the host as the call was made.
 */

/**
 * @typedef {import('../../win32/msvcrt/guest-code.js').GuestMemory
 *     & Pick<import('../../win32/msvcrt/guest-code.js').Guest, 'pointerBytes'>} Guest
 */
/** @typedef {import('../../win32/msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../../win32/msvcrt/guest-code.js').ptr} ptr */

/** Where each word lies in the row (`device-rows.js`'s ROW). */
const EMPTY = 0;
const ASKED = 4;
/** DIDEVICEOBJECTDATA's sizes: as before DirectX 8, and with uAppData at either width. */
const SIZE = 16;
const SIZE_DX8 = 20;
const SIZE_DX8_LONG = 24;

/**
 * HRESULT GetDeviceData(DWORD cbObjectData, LPDIDEVICEOBJECTDATA rgdod, LPDWORD pdwInOut,
 *                       DWORD dwFlags)
 *
 * A count that is not in the calling thread's own stack, all of which is committed, is the
 * host's: a bad pointer is its to answer.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} size @param {ptr} data
 * @param {ptr} count @param {u32} flags
 * @returns {u32}
 */
export function GetDeviceData({ u32, setU32, ptr, teb, pointerBytes, host }, self, size, data,
    count, flags) // eslint-disable-line no-unused-vars
{
    /** @type {ptr} */
    const row = ptr(self + pointerBytes);
    if (row === 0 || size !== SIZE && size !== (pointerBytes === 8 ? SIZE_DX8_LONG : SIZE_DX8))
    {
        return host();
    }
    const block = teb();
    const top = ptr(block + pointerBytes);
    const limit = ptr(block + pointerBytes * 2);
    if (count < limit || count >= top || count + 3 >= top)
    {
        return host();
    }
    if (u32(row + EMPTY) === 0)
    {
        return host();
    }
    setU32(row + ASKED, u32(row + ASKED) + 1);
    setU32(count, 0);
    return 0;
}
