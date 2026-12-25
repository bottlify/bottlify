/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * gameux - the Games Explorer (gameux.h): a setup adds its game by the file that carries its
 * definition, and asks whether parental controls let the person play it.
 *
 * IGameExplorer came with Windows Vista and IGameExplorer2 with 7; Windows 10 kept the class after
 * it had taken the Games folder away. There is no folder and no parental control here either: a
 * game is listed in the registry, so that it is updated and removed by its instance, its
 * definition is not read, which is said once, and everybody may play.
 */

import { E_INVALIDARG, E_POINTER, FILE_NOT_FOUND, S_OK } from '../common/automation.js';
import { describe } from '../common/com-interface.js';
import { decodeAnsi, encodeAnsi } from '../kernel32/locale.js';
import { HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE } from '../advapi32/hkeys.js';
import { wholeAddress } from '../../../system/address.js';
import { GUID_NULL, formatGuid } from '../../../system/guid.js';
import { foldName } from '../../../system/text.js';

export const CLSID_GAME_EXPLORER = '{9A5EA990-3034-4D6F-9128-01F3C61022BC}';
export const IID_IGAME_EXPLORER = '{E7B2FB72-D728-49B3-A5F2-18EBF5F1349E}';
export const IID_IGAME_EXPLORER2 = '{86874AA7-A1ED-450D-A7EB-B89E20B2FFF3}';

const REG_SZ = 1;
/** GAME_INSTALL_SCOPE: not installed, for the current user, for all users. */
const [GIS_NOT_INSTALLED, , GIS_ALL_USERS] = [1, 2, 3];
const GAMES = 'Software\\Microsoft\\Windows\\CurrentVersion\\GameUX\\Games';
/** The value a game's definition is found by, and its folder's. */
const DEFINITION = 'ConfigGDFBinaryPath';
const FOLDER = 'ConfigApplicationPath';

/**
 * @typedef {Object} GameExplorerHost
 * @property {{ registerClass: (clsid: string, factory: () => any) => void }} registry
 * @property {import('../common/guest.js').Guest} guest
 * @property {any} hive
 * @property {(path: string) => string | null} imageAt
 *     A file's whole path, its environment variables expanded; null where no file is.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** @param {GameExplorerHost} host */
export function registerGameExplorerClass(host){
    const { guest, hive } = host;
    let told = false;
    /** @param {number} at @returns {string} */
    const textAt = at=>guest.optionalText(wholeAddress(at), true) ?? '';
    /** The listed games, of this user and of all. */
    const listed = ()=>[HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE].flatMap(root=>{
        const games = hive.open(hive.root(root), GAMES);
        return games === null ? [] : hive.subkeys(games).map((/** @type {string} */ id)=>({
            id, games, path: decodeAnsi(hive.getValue(hive.open(games, id), DEFINITION)?.data
                ?? new Uint8Array(0)).split('\0')[0] }));
    });
    /** @param {(game: { id: string, path: string }) => boolean} is */
    const find = is=>listed().find(is) ?? null;
    /** @param {string} path */
    const byPath = path=>{
        const whole = foldName(host.imageAt(path) ?? path);
        return find(game=>foldName(game.path) === whole);
    };
    /** @param {number[]} words  The GUID, by value. */
    const byId = words=>{
        const id = formatGuid(new Uint8Array(Uint32Array.from(words.slice(0, 4),
            word=>word >>> 0).buffer));
        return find(game=>foldName(game.id) === foldName(id));
    };
    /** @param {any} game */
    const remove = game=>{
        if (!game)
        {
            return FILE_NOT_FOUND;
        }
        hive.remove(game.games, game.id);
        return S_OK;
    };
    /** @param {string} path @param {string} folder @param {number} scope @param {string} id */
    const add = (path, folder, scope, id)=>{
        if (!path || scope < GIS_NOT_INSTALLED || scope > GIS_ALL_USERS)
        {
            return E_INVALIDARG;
        }
        const definition = host.imageAt(path);
        if (definition === null)
        {
            return FILE_NOT_FOUND;
        }
        if (!told)
        {
            told = true;
            host.divergence?.('IGameExplorer::AddGame', 'there is no Games folder here: the game'
                + ' is listed in the registry, its definition not read');
        }
        const { key } = hive.create(hive.root(scope === GIS_ALL_USERS
            ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER), `${GAMES}\\${id}`);
        hive.setValue(key, DEFINITION, REG_SZ, encodeAnsi(`${definition}\0`));
        hive.setValue(key, FOLDER, REG_SZ, encodeAnsi(`${folder}\0`));
        return S_OK;
    };
    const newId = ()=>`{${crypto.randomUUID().toUpperCase()}}`;
    /** Everybody may play: there are no parental controls. @param {unknown} _state @param {number[]} args */
    const access = (_state, [path, out])=>{
        if (wholeAddress(out) === 0)
        {
            return E_POINTER;
        }
        guest.set32(wholeAddress(out), 1);
        return textAt(path) === '' ? E_INVALIDARG : S_OK;
    };

    const explorer = describe(IID_IGAME_EXPLORER, [
        'HRESULT AddGame(BSTR bstrGDFBinaryPath, BSTR bstrGameInstallDirectory, '
            + 'GAME_INSTALL_SCOPE installScope, GUID *pguidInstanceID)',
        'HRESULT RemoveGame(GUID guidInstanceID)',
        'HRESULT UpdateGame(GUID guidInstanceID)',
        'HRESULT VerifyAccess(BSTR bstrGDFBinaryPath, BOOL *pfHasAccess)',
    ], {
        AddGame: (_state, [path, folder, scope, instance])=>{
            const at = wholeAddress(instance);
            if (at === 0)
            {
                return E_POINTER;
            }
            const given = guest.guid(at);
            const id = given === GUID_NULL ? newId() : given;
            const hr = add(textAt(path), textAt(folder), scope | 0, id);
            if (hr === S_OK && given === GUID_NULL)
            {
                guest.setGuid(at, id);
            }
            return hr;
        },
        RemoveGame: (_state, words)=>remove(byId(words)),
        UpdateGame: (_state, words)=>(byId(words) ? S_OK : FILE_NOT_FOUND),
        VerifyAccess: access,
    });
    const explorer2 = describe(IID_IGAME_EXPLORER2, [
        'HRESULT InstallGame(LPCWSTR binaryGDFPath, LPCWSTR installDirectory, '
            + 'GAME_INSTALL_SCOPE installScope)',
        'HRESULT UninstallGame(LPCWSTR binaryGDFPath)',
        'HRESULT CheckAccess(LPCWSTR binaryGDFPath, BOOL *pHasAccess)',
    ], {
        // A game already there is installed over, as its newer version is.
        InstallGame: (_state, [path, folder, scope])=>add(textAt(path), textAt(folder), scope | 0,
            byPath(textAt(path))?.id ?? newId()),
        UninstallGame: (_state, [path])=>remove(byPath(textAt(path))),
        CheckAccess: access,
    });

    host.registry.registerClass(CLSID_GAME_EXPLORER, ()=>({ interfaces: [explorer, explorer2] }));
}
