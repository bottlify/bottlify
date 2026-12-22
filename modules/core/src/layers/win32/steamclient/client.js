/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Steam client as an installed one shows itself to any program: where it is, what
 * it puts in a game's environment and what it says in the registry. Its library, which
 * a game that asks for it loads, is `functions.js`.
 */

import { dwordBytes } from '../shlwapi/text.js';

/**
 * `ownershipTickets`: each owned app's ticket as Steam signed it for this account, what
 * ISteamAppTicket hands a game. `clientFiles`: the client's own DLLs as Valve distributes
 * them (`steam/client.js`), to be opened and checked, never run.
 *
 * @typedef {{ ownershipTickets?: Record<number, Uint8Array>,
 *     clientFiles?: Record<string, Uint8Array> }} SteamSigned
 */

/**
 * The account signed in: `apps`, the app ids its licences grant; `appId`, the app being
 * run, where the launcher knows it; `language`, Steam's name of it ("english").
 *
 * @typedef {SteamSigned & { steamId: string, accountName: string, personaName?: string,
 *     apps: number[], appId?: number, language?: string }} SteamAccount
 */

const HKEY_CURRENT_USER = 0x80000001;
const REG_SZ = 1;
const REG_DWORD = 4;

/** Where the client's files are, as an installed Steam's registry says. */
export const STEAM_PATH = 'C:\\Program Files (x86)\\Steam';

/**
 * What Steam puts in the environment of a game it starts: the app, the game
 * (the same id for a game that is no mod), that the client started it, and
 * where the client is. A DRM wrapper reads it to tell a launch by Steam from
 * one by hand, which it hands back to the client to start (`steam-start.js`).
 *
 * @param {number} appId
 * @returns {Record<string, string>}
 */
export function steamLaunchEnvironment(appId){
    const id = String(appId >>> 0);
    return { SteamAppId: id, SteamGameId: id, SteamOverlayGameId: id,
        SteamClientLaunch: '1', SteamEnv: '1', SteamPath: STEAM_PATH };
}

/**
 * The client library a process of this width loads, as `ActiveProcess` names it.
 *
 * @param {number} pointerSize
 */
export const steamClientDll = pointerSize=>(pointerSize === 8
    ? 'steamclient64.dll' : 'steamclient.dll');

/**
 * Tells the registry a client is running, as Steam does while it runs: its
 * pid and the library a game loads (`ActiveProcess`), its directory, and the
 * account signed in (`ActiveUser`, the account id: the low half of the Steam
 * ID).
 *
 * @param {any} hive  The registry service (`registry-service.js`).
 * @param {{ pid: number, account: SteamAccount }} running
 */
export function announceSteamClient(hive, { pid, account }){
    // The hive keeps a string narrow, as RegSetValueExA hands it over.
    /** @param {string} text */
    const sz = text=>Uint8Array.from([...text, '\0'], character=>character.charCodeAt(0) & 0xff);
    const user = hive.root(HKEY_CURRENT_USER);
    const { key: steam } = hive.create(user, 'Software\\Valve\\Steam');
    // Written as Steam writes them: forward slashes, lower case.
    const slashed = (/** @type {string} */ path)=>path.replaceAll('\\', '/').toLowerCase();
    hive.setValue(steam, 'SteamPath', REG_SZ, sz(slashed(STEAM_PATH)));
    hive.setValue(steam, 'SteamExe', REG_SZ, sz(slashed(`${STEAM_PATH}\\steam.exe`)));
    hive.setValue(steam, 'Language', REG_SZ, sz(account.language ?? 'english'));
    const { key: active } = hive.create(user, 'Software\\Valve\\Steam\\ActiveProcess');
    hive.setValue(active, 'pid', REG_DWORD, dwordBytes(pid));
    hive.setValue(active, 'SteamClientDll', REG_SZ, sz(`${STEAM_PATH}\\${steamClientDll(4)}`));
    hive.setValue(active, 'SteamClientDll64', REG_SZ, sz(`${STEAM_PATH}\\${steamClientDll(8)}`));
    hive.setValue(active, 'ActiveUser', REG_DWORD,
        dwordBytes(Number(BigInt(account.steamId) & 0xffffffffn)));
}
