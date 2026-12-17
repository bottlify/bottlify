/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * steamclient -- the Steam client's side of a game's Steamworks calls,
 * answered by the engine for the account the person signed in with.
 *
 * A game's steam_api.dll finds a running client through the registry
 * (`HKCU\Software\Valve\Steam\ActiveProcess`: the client's pid and the path of
 * its steamclient.dll), loads that library and asks it for interfaces by
 * version (`CreateInterface`), then pumps its callbacks through the
 * `Steam_*` exports. The client itself -- a process with a browser for a
 * window -- has nothing to add to a game: what the game asks is who is signed
 * in, whether the app is owned, the language, and the callbacks that answer
 * those. They are answered here from what the launcher established with the
 * person's own sign-in (`SteamAccount`): the account and the apps its licences
 * grant. An app the account does not own is not answered as owned.
 *
 * Every export is cdecl; the interfaces are C++ objects whose methods are
 * thiscall (MSVC), laid out in the Steamworks SDK headers' order (objects.js).
 */

import { dwordBytes } from '../shlwapi/text.js';
import { createSteamObjects } from './objects.js';
import { struct } from '../../../system/layout.js';
import { verifyGuestRange } from '../../../system/port.js';
import { utf8 } from '../../../system/text.js';
import { signed as signedSpec } from '../../../system/signature.js';

/**
 * @typedef {Object} SteamAccount
 * @property {string} steamId     64-bit, decimal.
 * @property {string} accountName
 * @property {string} [personaName]
 * @property {number[]} apps      The app ids the account's licences grant.
 * @property {number} [appId]     The app being run, where the launcher knows it.
 * @property {string} [language]  Steam's name of it: "english".
 * @property {Record<number, Uint8Array>} [ownershipTickets]  Each app's ownership ticket
 *     as Steam signed it for this account (EMsg 858, through the embedder's session):
 *     what ISteamAppTicket hands a game. An app with none -- not owned -- gets none.
 * @property {Record<string, Uint8Array>} [clientFiles]  The Steam client's own DLLs by
 *     name (`steamclient.dll`, `steamclient64.dll`), as Valve distributes them
 *     (`steam/client.js`): data the installed client's files hold, which a program
 *     may open and check; never run. Absent, those files hold the engine's images.
 */

/**
 * @typedef {Object} SteamclientHost
 * @property {import('../common/guest.js').Guest} guest  steamclient64.dll's at 8 bytes
 * @property {(bytes: number) => number} allocate  Memory kept for the run.
 * @property {(name: string, fn: any) => number} register  A handler placed in guest code.
 * @property {(high: number) => void} answerHigh
 * @property {(name: string) => string | null} environment  The process's variable.
 * @property {SteamAccount | null} account
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(text: string) => void} [log]
 * @property {SteamFiles} [files]  The guest's files, where the account's cloud
 *     files are kept; absent, the cloud holds nothing and takes nothing.
 */

/**
 * @typedef {Uint8Array | {guest: import('../common/guest.js').Guest, at: number,
 *     length: number}} CloudSource
 */

/**
 * @typedef {Object} SteamFiles
 * @property {(path: string) => Uint8Array | Promise<Uint8Array> | null} read  May load lazily.
 * @property {(path: string, length: number, put: (part: Uint8Array, offset: number) => void)
 *     => number | Promise<number>} readInto
 * @property {(path: string, source: CloudSource) => boolean} write  Consumed synchronously.
 * @property {(path: string) => boolean} remove
 * @property {(folder: string) => { name: string, size: number, modified: number }[]} list
 *     Every file below it, named from it with `/` between folders; none for no folder.
 */

/** k_EUniversePublic. */
const UNIVERSE_PUBLIC = 1;
/**
 * UserStatsReceived_t's callback id and size: game id, result, user. CSteamID
 * is declared under pack(1), so the user follows the result at 12, and only
 * the 64-bit game id rounds the size up to 24.
 */
const USER_STATS_RECEIVED = 1101;
const USER_STATS_RECEIVED_SIZE = 24;
const USER_STATS_RECEIVED_USER = 12;
/** CallbackMsg_t: user, callback id, its data, its size. */
const CALLBACK_MSG = struct([['m_hSteamUser', 'u32'], ['m_iCallback', 'i32'],
    ['m_pubParam', 'ptr'], ['m_cubParam', 'i32']]);
/** A client's ticket for its game's server: bytes enough for what a game passes on. */
const AUTH_TICKET_SIZE = 240;
/** EBeginAuthSessionResult, EAuthSessionResponse. */
const BEGIN_AUTH_OK = 0;
const AUTH_SESSION_OK = 0;
/**
 * ValidateAuthTicketResponse_t: the client, the response, the owner. CSteamID
 * is declared under pack(1): the owner follows the response at 12, and
 * nothing in it is aligned past four bytes.
 */
const VALIDATE_AUTH_TICKET = 143;
const VALIDATE_AUTH_TICKET_SIZE = 20;
/** GSClientApprove_t: the client and its owner. */
const CLIENT_APPROVE = 201;
const CLIENT_APPROVE_SIZE = 16;
/** EUserHasLicenseForAppResult. */
const HAS_LICENSE = 0;
const DOES_NOT_HAVE_LICENSE = 1;
/**
 * SteamAPICallCompleted_t: the call, the callback its result is, the result's
 * size -- what steam_api's call results learn a call finished from.
 */
const API_CALL_COMPLETED = 703;
const API_CALL_COMPLETED_SIZE = 16;
/** ESteamAPICallFailure. */
const CALL_FAILURE_NONE = -1;
const CALL_FAILURE_INVALID_HANDLE = 2;
/** CheckFileSignature_t, and the ECheckFileSignature the client knows: it holds no app's signatures. */
/** k_unMaxCloudFileChunkSize: a larger file is refused. */
const MAX_CLOUD_FILE = 100 * 1024 * 1024;
/** The quota said to a game, a byte count in a dword. */
const CLOUD_QUOTA = 1024 * 1024 * 1024;
/** k_ERemoteStoragePlatformAll. */
const PLATFORM_ALL = 0xffffffff;
const MAX_PATH = 260;

const CHECK_FILE_SIGNATURE = 705;
const NO_SIGNATURES_FOR_THIS_APP = 3;

/**
 * @param {SteamclientHost} host
 */
export function createSteamclientFunctions(host){
    const { account, guest } = host;
    const writeDword = guest.set32;
    /** @param {number} address @param {string} text @param {number} room  Bytes, the NUL among them. */
    const giveUtf8 = (address, text, room)=>{
        if (!address || room <= 0)
        {
            return;
        }
        const bytes = utf8.encode(text).subarray(0, room - 1);
        guest.setBytes(address, Uint8Array.of(...bytes, 0));
    };

    /** Strings the client hands out, which stay put for as long as the run. */
    const constants = new Map();
    /** @param {string} text */
    const constant = text=>{
        if (!constants.has(text))
        {
            const bytes = utf8.encode(text);
            const at = host.allocate(bytes.length + 1);
            guest.setBytes(at, Uint8Array.of(...bytes, 0));
            constants.set(text, at);
        }
        return /** @type {number} */ (constants.get(text));
    };

    const steamId = BigInt(account?.steamId ?? 0);
    const language = account?.language ?? 'english';
    /** @param {number} app */
    const owns = app=>(account?.apps ?? []).includes(app >>> 0);
    /**
     * The app running: as the launcher said, else as Steam would have told the
     * process through its environment when it started it.
     */
    const appId = ()=>account?.appId ?? Number(host.environment('SteamAppId')
        ?? host.environment('SteamGameId') ?? 0);

    /**
     * Callbacks waiting for the game to pump them, by the pipe they arrive
     * on -- the user's and a game server's are pumped apart, and steam_api
     * hands each only to the callbacks registered for its side:
     * Steam_BGetCallback hands the oldest out, Steam_FreeLastCallback lets
     * it go.
     *
     * @type {Map<number, { id: number, data: Uint8Array }[]>}
     */
    const pending = new Map();
    /** @param {number} pipe @param {number} id @param {Uint8Array} data */
    const post = (pipe, id, data)=>{
        pending.set(pipe, [...pending.get(pipe) ?? [], { id, data }]);
    };
    /** The pipes made, the first the user's; a game server's is the one CreateLocalUser named. */
    let pipes = 0;
    let serverPipe = 0;
    /** A game server's own ID: an anonymous game server's, in the public universe. */
    const serverId = (1n << 56n) | (4n << 52n) | 1n;
    /** @param {string} version */
    const isServer = version=>version.startsWith('SteamGameServer');

    /**
     * The ticket a client hands the server it connects to. Its contents are
     * opaque to the game, which only passes it on to its own server; the
     * account's Steam ID is in it, for whoever looks.
     *
     * @param {number} buffer @param {number} room
     * @returns {number} its length, 0 when it does not fit
     */
    const writeTicket = (buffer, room)=>{
        const ticket = new Uint8Array(AUTH_TICKET_SIZE);
        const view = new DataView(ticket.buffer);
        view.setUint32(0, AUTH_TICKET_SIZE, true);
        view.setBigUint64(4, steamId, true);
        view.setUint32(12, appId(), true);
        if (!buffer || room < ticket.length)
        {
            return 0;
        }
        guest.setBytes(buffer, ticket);
        return ticket.length;
    };
    /** @type {number} the CallbackMsg_t and data last handed out, until freed */
    let message = 0;

    /**
     * An API call's result, by the SteamAPICall_t the method returned. Every
     * call here completes at once; a game polls IsAPICallCompleted or waits
     * for SteamAPICallCompleted_t, then fetches the result by its callback id.
     * A result is kept for the run rather than dropped once fetched: a game
     * issues a handful, and one polled again after its fetch still answers.
     *
     * @type {Map<bigint, { id: number, data: Uint8Array }>}
     */
    const results = new Map();
    let lastCall = 0n;
    /** @param {number} id @param {Uint8Array} data @returns {bigint} the call */
    const complete = (id, data)=>{
        const call = ++lastCall;
        results.set(call, { id, data });
        const done = new Uint8Array(API_CALL_COMPLETED_SIZE);
        const view = new DataView(done.buffer);
        view.setBigUint64(0, call, true);
        view.setInt32(8, id, true);
        view.setUint32(12, data.length, true);
        post(1, API_CALL_COMPLETED, done);
        return call;
    };
    /** @param {number} low @param {number} high */
    const callOf = (low, high)=>results.get((BigInt(high >>> 0) << 32n) | BigInt(low >>> 0));
    /** @param {number} at @param {boolean} value */
    const writeBool = (at, value)=>{
        if (at)
        {
            guest.set8(at, value ? 1 : 0);
        }
    };
    /**
     * GetAPICallResult's answer: the result copied out when it is the
     * callback asked for and fits, failed otherwise.
     *
     * @param {number[]} args  The call's two halves, out, its size, the callback expected, failed.
     */
    const fetchResult = ([low, high, out, size, expected, failed])=>{
        const result = callOf(low, high);
        const ok = !!result && result.id === expected && result.data.length <= size
            && out !== 0;
        if (ok)
        {
            guest.setBytes(out, result.data);
        }
        writeBool(failed, !ok);
        return ok ? 1 : 0;
    };

    /** Where the client keeps the account's cloud files for the app on the machine. */
    const remoteFolder = ()=>`${STEAM_PATH}\\userdata\\${Number(steamId & 0xffffffffn)}`
        + `\\${appId()}\\remote`;
    /**
     * A cloud file's path by the name the game gives it, folders in it
     * written with either slash.
     *
     * @param {number} name
     */
    const remotePath = name=>`${remoteFolder()}\\${guest.cstr(name, MAX_PATH)
        .replace(/\//g, '\\')}`;
    const remoteFiles = ()=>host.files?.list(remoteFolder()) ?? [];
    /** @param {number} name */
    const remoteEntry = name=>{
        const wanted = guest.cstr(name, MAX_PATH).replace(/\\/g, '/').toLowerCase();
        return remoteFiles().find(entry=>entry.name.toLowerCase() === wanted) ?? null;
    };

    /** Every behaviour by method name, shared by every version that has it. */
    /** @type {Record<string, import('./objects.js').Behaviour>} */
    const behaviours = {
        // ISteamClient
        CreateSteamPipe: ()=>++pipes,
        BReleaseSteamPipe: ()=>1,
        ConnectToGlobalUser: ([pipe])=>pipe,
        // A local user is a game server's: the pipe it is made on is the server's.
        CreateLocalUser: ([pipeOut])=>{
            serverPipe = ++pipes;
            if (pipeOut)
            {
                writeDword(pipeOut, serverPipe);
            }
            return serverPipe;
        },
        GetIPCCallCount: ()=>0,
        BShutdownIfAllPipesClosed: ()=>0,
        RunFrame: ()=>0,
        SetWarningMessageHook: ()=>0,
        Set_SteamAPI_CCheckCallbackRegisteredInProcess: ()=>0,
        DestroyAllInterfaces: ()=>0,
        ReleaseUser: ()=>0,

        // ISteamUser, and ISteamGameServer where the names are shared
        GetHSteamUser: ()=>1,
        BLoggedOn: ()=>(account ? 1 : 0),
        GetSteamID: (args, version)=>(isServer(version) ? serverId : steamId),
        // The connection to a game's own server: the ticket it passes on.
        InitiateGameConnection: ([buffer, room])=>writeTicket(buffer, room | 0),
        GetAuthSessionTicket: ([buffer, room, length])=>{
            const written = writeTicket(buffer, room | 0);
            if (length)
            {
                writeDword(length, written);
            }
            return written === 0 ? 0 : 1;
        },
        CancelAuthTicket: ()=>0,
        EndAuthSession: ()=>0,
        TerminateGameConnection: ()=>0,
        // A server checking a client's ticket: the signed-in account is who
        // connects, and owns what it runs.
        BeginAuthSession: ([, , low, high], version)=>{
            if (isServer(version))
            {
                const response = new Uint8Array(VALIDATE_AUTH_TICKET_SIZE);
                const view = new DataView(response.buffer);
                view.setUint32(0, low, true);
                view.setUint32(4, high, true);
                view.setUint32(8, AUTH_SESSION_OK, true);
                view.setUint32(12, low, true);
                view.setUint32(16, high, true);
                post(serverPipe, VALIDATE_AUTH_TICKET, response);
            }
            return BEGIN_AUTH_OK;
        },
        SendUserConnectAndAuthenticate: ([, , , out])=>{
            const approve = new Uint8Array(CLIENT_APPROVE_SIZE);
            const view = new DataView(approve.buffer);
            view.setBigUint64(0, steamId, true);
            view.setBigUint64(8, steamId, true);
            post(serverPipe, CLIENT_APPROVE, approve);
            if (out)
            {
                guest.set64(out, steamId);
            }
            return 1;
        },
        BSecure: ()=>0,
        InitGameServer: ()=>1,
        LogOnAnonymous: ()=>0,
        LogOn: ()=>0,
        GetPlayerSteamLevel: ()=>1,
        BIsBehindNAT: ()=>0,
        UserHasLicenseForApp: ([, , app])=>(owns(app) ? HAS_LICENSE : DOES_NOT_HAVE_LICENSE),
        GetUserDataFolder: ([buffer, size])=>{
            giveUtf8(buffer, `C:\\Program Files (x86)\\Steam\\userdata\\${
                Number(steamId & 0xffffffffn)}\\${appId()}\\local`, size | 0);
            return 1;
        },

        // ISteamAppTicket: the ownership ticket Steam signed, whole, and where in
        // it the app id, the Steam ID and the signature are (the ticket's first
        // dword is the length the signature follows). None for an app the
        // account was given no ticket for, as Steam has none for one it does
        // not own; none either into a buffer too small.
        GetAppOwnershipTicketData: ([app, buffer, size, appAt, steamIdAt, signatureAt,
            signatureSize])=>{
            const ticket = account?.ownershipTickets?.[app >>> 0];
            if (!ticket || ticket.length < 24 || !buffer
                || (size >>> 0) < ticket.length)
            {
                return 0;
            }
            const signed = new DataView(ticket.buffer, ticket.byteOffset, 4).getUint32(0, true);
            guest.setBytes(buffer, ticket);
            for (const [out, value] of /** @type {const} */ ([[appAt, 16], [steamIdAt, 8],
                [signatureAt, signed], [signatureSize, ticket.length - signed]]))
            {
                if (out)
                {
                    writeDword(out, value);
                }
            }
            return ticket.length;
        },

        // ISteamApps
        BIsSubscribed: ()=>(owns(appId()) ? 1 : 0),
        BIsSubscribedApp: ([app])=>(owns(app) ? 1 : 0),
        BIsAppInstalled: ([app])=>(owns(app) ? 1 : 0),
        BIsDlcInstalled: ([app])=>(owns(app) ? 1 : 0),
        BIsLowViolence: ()=>0,
        BIsCybercafe: ()=>0,
        BIsVACBanned: ()=>0,
        BIsSubscribedFromFreeWeekend: ()=>0,
        BIsSubscribedFromFamilySharing: ()=>0,
        GetDLCCount: ()=>0,
        GetCurrentGameLanguage: ()=>constant(language),
        GetAvailableGameLanguages: ()=>constant(language),
        GetAppOwner: ()=>steamId,
        GetCurrentBetaName: ()=>0,
        GetAppBuildId: ()=>0,
        GetLaunchQueryParam: ()=>constant(''),

        // ISteamUtils
        GetAppID: ()=>appId(),
        GetConnectedUniverse: ()=>UNIVERSE_PUBLIC,
        GetServerRealTime: ()=>Math.floor(Date.now() / 1000),
        GetIPCountry: ()=>constant('US'),
        GetSecondsSinceAppActive: ()=>0,
        GetSecondsSinceComputerActive: ()=>0,
        GetCurrentBatteryPower: ()=>255,
        IsOverlayEnabled: ()=>0,
        BOverlayNeedsPresent: ()=>0,
        IsSteamRunningInVR: ()=>0,
        IsSteamInBigPictureMode: ()=>0,
        IsSteamChinaLauncher: ()=>0,
        GetSteamUILanguage: ()=>constant(language),
        IsAPICallCompleted: ([low, high, failed])=>{
            const known = !!callOf(low, high);
            writeBool(failed, !known);
            return known ? 1 : 0;
        },
        GetAPICallFailureReason: ([low, high])=>(callOf(low, high)
            ? CALL_FAILURE_NONE : CALL_FAILURE_INVALID_HANDLE),
        GetAPICallResult: fetchResult,
        CheckFileSignature: ()=>complete(CHECK_FILE_SIGNATURE,
            new Uint8Array(Uint32Array.of(NO_SIGNATURES_FOR_THIS_APP).buffer)),

        // ISteamFriends
        GetPersonaName: ()=>constant(account?.personaName ?? account?.accountName ?? ''),
        GetPersonaState: ()=>1,
        GetFriendCount: ()=>0,
        GetClanCount: ()=>0,
        GetFriendPersonaName: ()=>constant(''),

        // ISteamUserStats: the stats are there as soon as they are asked for,
        // and none is set.
        RequestCurrentStats: ()=>{
            const data = new Uint8Array(USER_STATS_RECEIVED_SIZE);
            const view = new DataView(data.buffer);
            view.setBigUint64(0, BigInt(appId()), true);
            view.setUint32(8, 1, true);
            view.setBigUint64(USER_STATS_RECEIVED_USER, steamId, true);
            post(1, USER_STATS_RECEIVED, data);
            return 1;
        },
        GetAchievement: ([, achieved])=>{
            if (achieved)
            {
                guest.set8(achieved, 0);
            }
            return 1;
        },
        StoreStats: ()=>1,
        SetAchievement: ()=>1,
        ClearAchievement: ()=>1,
        GetNumAchievements: ()=>0,

        // ISteamRemoteStorage: the account's cloud files for the app, where the
        // client keeps them on the machine (`remoteFolder`), so they stay with
        // the bottle as the program's other files do. Nothing is synchronised
        // with Steam's servers.
        FileWrite: ([name, data, size])=>{
            if (!host.files || (size | 0) < 0 || (size | 0) > MAX_CLOUD_FILE
                || (!data && (size | 0) > 0))
            {
                return 0;
            }
            return host.files.write(remotePath(name), { guest, at: data, length: size | 0 })
                ? 1 : 0;
        },
        FileRead: ([name, data, size])=>{
            if (!data || (size | 0) <= 0)
            {
                return 0;
            }
            return host.files?.readInto(remotePath(name), size | 0,
                (part, offset)=>guest.setBytes(data + offset, part)) ?? 0;
        },
        FileExists: ([name])=>(remoteEntry(name) ? 1 : 0),
        FilePersisted: ([name])=>(remoteEntry(name) ? 1 : 0),
        GetFileSize: ([name])=>remoteEntry(name)?.size ?? 0,
        GetFileTimestamp: ([name])=>BigInt(Math.floor((remoteEntry(name)?.modified ?? 0) / 1000)),
        FileDelete: ([name])=>(host.files?.remove(remotePath(name)) ? 1 : 0),
        // Forgetting leaves the file on the machine, which is all there is here.
        FileForget: ([name])=>(remoteEntry(name) ? 1 : 0),
        GetFileCount: ()=>remoteFiles().length,
        GetFileNameAndSize: ([index, sizeAt])=>{
            const entry = remoteFiles()[index | 0];
            if (sizeAt)
            {
                writeDword(sizeAt, entry?.size ?? 0);
            }
            return entry ? constant(entry.name) : constant('');
        },
        // Two counts the quota is said in: dwords before the interface's
        // thirteenth version, eight bytes since.
        GetQuota: ([totalAt, availableAt], version)=>{
            const used = remoteFiles().reduce((sum, entry)=>sum + entry.size, 0);
            const wide = Number(version.match(/(\d+)$/)?.[1] ?? 0) >= 13;
            for (const [at, value] of [[totalAt, CLOUD_QUOTA], [availableAt,
                Math.max(0, CLOUD_QUOTA - used)]])
            {
                if (at)
                {
                    (wide ? guest.set64 : guest.set32)(at, value);
                }
            }
            return 1;
        },
        IsCloudEnabledForAccount: ()=>(host.files ? 1 : 0),
        IsCloudEnabledForApp: ()=>(host.files ? 1 : 0),
        GetSyncPlatforms: ([name])=>(remoteEntry(name) ? PLATFORM_ALL : 0),
    };

    const objects = createSteamObjects({ register: host.register, allocate: host.allocate,
        guest, answerHigh: host.answerHigh, divergence: host.divergence }, behaviours);

    // A version is asked for by its string, the last argument of every
    // GetISteam* call.
    /** @param {number[]} args */
    const byVersion = args=>{
        const version = guest.cstr(args.at(-1) ?? 0, 128);
        const object = objects.objectFor(version);
        host.log?.(`${version}: ${object === 0 ? 'none' : `0x${object.toString(16)}`}`);
        return object;
    };
    for (const name of ['GetISteamUser', 'GetISteamGameServer', 'GetISteamFriends',
        'GetISteamUtils', 'GetISteamMatchmaking', 'GetISteamMatchmakingServers',
        'GetISteamGenericInterface', 'GetISteamUserStats', 'GetISteamGameServerStats',
        'GetISteamApps', 'GetISteamNetworking', 'GetISteamRemoteStorage', 'GetISteamScreenshots',
        'GetISteamGameSearch', 'GetISteamHTTP', 'GetISteamUnifiedMessages',
        'DEPRECATED_GetISteamUnifiedMessages', 'GetISteamController', 'GetISteamUGC',
        'GetISteamAppList', 'GetISteamMusic', 'GetISteamMusicRemote', 'GetISteamHTMLSurface',
        'GetISteamInventory', 'GetISteamVideo', 'GetISteamParentalSettings', 'GetISteamInput',
        'GetISteamParties', 'GetISteamRemotePlay'])
    {
        behaviours[name] = byVersion;
    }

    /**
     * @param {number} argBytes @param {(args: number[]) => number | void} [handler]
     * @param {number[]} [quadwords]  The eight-byte arguments, by first dword:
     *     one slot each to an x86-64 caller.
     */
    const cdecl = (argBytes, handler = ()=>0, quadwords)=>({
        convention: /** @type {'cdecl'} */ ('cdecl'), argBytes,
        handler: (/** @type {number[]} */ args)=>handler(args) ?? 0,
        ...quadwords ? { quadwords } : {},
    });

    return {
        /** The return code is 0 for an interface there is, 1 for none. */
        CreateInterface: { sig: 'void* CreateInterface(const char* version, int* returnCode)',
            ...cdecl(8, ([name, code])=>{
                const version = guest.cstr(name, 128);
                const object = account ? objects.objectFor(version) : 0;
                host.log?.(`CreateInterface ${version}: ${object === 0 ? 'none'
                    : `0x${object.toString(16)}`}`);
                if (code)
                {
                    writeDword(code, object === 0 ? 1 : 0);
                }
                return object;
            }) },

        /** The oldest callback waiting, in memory that stays until it is freed. */
        Steam_BGetCallback: signedSpec(
            'bool Steam_BGetCallback(HSteamPipe, CallbackMsg_t*, '
                + 'HSteamCall*)',
            cdecl(12, ([pipe, out])=>{
                const next = pending.get(pipe)?.shift();
                if (!next || !out)
                {
                    return 0;
                }
                host.log?.(`callback ${next.id} (${next.data.length} bytes) to pipe ${pipe}`);
                message = host.allocate(next.data.length);
                guest.setBytes(message, next.data);
                const MSG = CALLBACK_MSG.at(guest.pointerSize);
                guest.fill(out, 0, MSG.SIZE);
                guest.set32(out + MSG.m_hSteamUser, pipe);
                guest.set32(out + MSG.m_iCallback, next.id);
                guest.setPtr(out + MSG.m_pubParam, message);
                guest.set32(out + MSG.m_cubParam, next.data.length);
                return 1;
            })),
        Steam_FreeLastCallback: signedSpec(
            'void Steam_FreeLastCallback(HSteamPipe)',
            cdecl(4, ()=>{
                message = 0;
            })),
        Steam_GetAPICallResult: signedSpec(
            'bool Steam_GetAPICallResult(HSteamPipe, '
                + 'SteamAPICall_t, void* callback, int size, int expected, bool* failed)',
            cdecl(28, ([, ...args])=>fetchResult(args), [1])),
        Steam_ReleaseThreadLocalMemory: signedSpec(
            'void Steam_ReleaseThreadLocalMemory(bool threadExit)',
            cdecl(4)),
        Steam_GetHSteamUserCurrent: signedSpec(
            'HSteamUser Steam_GetHSteamUserCurrent(void)',
            cdecl(0, ()=>(account ? 1 : 0))),
        Steam_RegisterInterfaceFuncs: signedSpec(
            'void Steam_RegisterInterfaceFuncs(void* module)',
            cdecl(4)),
        Steam_RunCallbacks: signedSpec(
            'void Steam_RunCallbacks(HSteamPipe, bool gameServer)',
            cdecl(8)),
        Steam_SetMinidumpSteamID: signedSpec(
            'void Steam_SetMinidumpSteamID(uint64)',
            cdecl(8, undefined, [0])),

        // The crash reporter's: there is nobody to report to.
        Breakpad_SteamMiniDumpInit: cdecl(12),
        Breakpad_SteamSetAppID: cdecl(4),
        Breakpad_SteamSetSteamID: cdecl(8, undefined, [0]),
        Breakpad_SteamWriteMiniDumpSetComment: cdecl(4),
        Breakpad_SteamWriteMiniDumpUsingExceptionInfoWithBuildId: cdecl(8),
    };
}

/**
 * The guest's files as the client's cloud reaches them, through the
 * filesystem layer's own calls; reads through the volume every file call
 * reads, which fetches what a lazily read session has not read yet.
 *
 * @param {any} filesystem  The filesystem layer's API.
 * @param {any} volume  kernel32's volume over it (`createVolume`).
 * @returns {SteamFiles}
 */
export function steamFilesOf(filesystem, volume){
    /** @param {string} path */
    const folderOf = path=>path.slice(0, path.lastIndexOf('\\'));
    /** @param {string} folder */
    const makeFolders = folder=>{
        const parts = folder.split('\\');
        for (let count = 2; count <= parts.length; count++)
        {
            const prefix = parts.slice(0, count).join('\\');
            if (!filesystem.stat(prefix))
            {
                filesystem.createDirectory(prefix);
            }
        }
    };
    /**
     * @param {string} folder @param {string} prefix
     * @returns {{ name: string, size: number, modified: number }[]}
     */
    const below = (folder, prefix)=>filesystem.list(folder).flatMap((/** @type {any} */ entry)=>
        (entry.directory
            ? below(`${folder}\\${entry.name}`, `${prefix}${entry.name}/`)
            : [{ name: `${prefix}${entry.name}`, size: entry.size, modified: entry.modified }]));
    /**
     * Keep the file open through a lazy volume fetch. Only the guest address
     * crosses the wait, never a borrowed destination view.
     * @template T, M
     * @param {string} path @param {M} missing
     * @param {(node: any, size: number) => T | Promise<T>} read
     * @returns {T | Promise<T> | M}
     */
    const fromFile = (path, missing, read)=>{
        const entry = volume.stat(path);
        const node = entry && !entry.isDirectory ? volume.open(path, { read: true }) : null;
        if (!node)
        {
            return missing;
        }
        let result;
        try
        {
            result = read(node, entry.size);
        }
        catch (e){
            volume.close(node);
            throw e;
        }
        if (result instanceof Promise)
        {
            return result.finally(()=>volume.close(node));
        }
        volume.close(node);
        return result;
    };
    /** @param {any} handle @param {CloudSource} source */
    const writeFile = (handle, source)=>{
        let complete = false;
        try
        {
            if (source instanceof Uint8Array)
            {
                complete = filesystem.write(handle, source) === source.length;
            }
            else
            {
                complete = !source.length || source.guest.foldBytes(source.at, source.length,
                    (ok, offset, part)=>ok && filesystem.write(handle, part) === part.length, true);
            }
            return complete;
        }
        finally
        {
            if (!complete)
            {
                // A single refused write left the newly opened file empty.
                // Discard any prefix accepted before a later part failed.
                filesystem.seek(handle, 0, filesystem.SeekFrom.BEGIN);
                filesystem.setEndOfFile(handle);
            }
        }
    };
    return {
        read: path=>fromFile(path, null, (node, size)=>volume.read(node, 0, size)),
        readInto: (path, length, put)=>fromFile(path, 0,
            (node, size)=>volume.readInto(node, 0, Math.min(size, length), put)),
        write: (path, source)=>{
            if (!(source instanceof Uint8Array) && source.length)
            {
                // Check the whole input before CREATE_ALWAYS truncates the file.
                verifyGuestRange(source.guest, source.at, source.length);
            }
            try
            {
                makeFolders(folderOf(path));
                const handle = filesystem.open(path,
                    { write: true, disposition: filesystem.Disposition.CREATE_ALWAYS });
                try
                {
                    return writeFile(handle, source);
                }
                finally
                {
                    filesystem.close(handle);
                }
            }
            catch {
                // A folder of that name, or no room: the write is refused.
                return false;
            }
        },
        remove: path=>{
            if (!filesystem.stat(path))
            {
                return false;
            }
            filesystem.deleteFile(path);
            return true;
        },
        list: folder=>(filesystem.stat(folder)?.directory ? below(folder, '') : []),
    };
}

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
