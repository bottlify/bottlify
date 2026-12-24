/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The registry hive: keys, the values hanging off them, and nothing else.
 *
 * This is a store, not an API surface -- it knows nothing about handles, guest
 * memory or error codes. What it does know are the two rules that make a
 * registry a registry rather than a nested map: names compare without regard to
 * case, and string data carries its own terminator. Both are the kind of detail
 * a program only notices by failing to find a setting it wrote itself.
 *
 * A session's registry outlives the session, so the whole tree converts to a
 * plain JSON-able object and back.
 *
 * HKEY_CLASSES_ROOT is not a tree of its own. It is a view of two others: the
 * machine's classes under HKLM\Software\Classes and the user's under
 * HKCU\Software\Classes, the user's lying over the machine's. A class an
 * installer registers under one name is found under the other, and a program
 * that registers a COM server under HKLM\Software\Classes has it activated by
 * code that only ever reads the classes root.
 */

import { inView } from './wow64-registry.js';
import { takeBytes } from '../../../system/owned-bytes.js';
import { ownedBytes } from '../../../system/port.js';
import { foldName } from '../../../system/text.js';
import {
    PROCESSOR, PROCESSOR_IDENTIFIER, PROCESSOR_NAME, processorCount,
} from '../kernel32/processor.js';
import { windowsNumber, windowsVersion } from '../kernel32/versions.js';
import { DOCUMENT_CLASSES } from '../msxml/dom.js';
import { USER_SID_TEXT } from './tokens.js';
import { HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, HKEY_USERS } from './hkeys.js';

export { HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, HKEY_USERS } from './hkeys.js';

/** Value types. The numbers are the guest's, not ours. */
export const REG_NONE = 0;
export const REG_SZ = 1;
export const REG_EXPAND_SZ = 2;
export const REG_BINARY = 3;
export const REG_DWORD = 4;
export const REG_MULTI_SZ = 7;

/** Types whose data is text, and is therefore expected to end in a terminator. */
const STRING_TYPES = new Set([REG_SZ, REG_EXPAND_SZ, REG_MULTI_SZ]);

/** The roots that are trees of their own; the classes root is a view of two of them. */
const ROOT_NAMES = new Map([
    [HKEY_CURRENT_USER, 'HKEY_CURRENT_USER'],
    [HKEY_LOCAL_MACHINE, 'HKEY_LOCAL_MACHINE'],
    [HKEY_USERS, 'HKEY_USERS'],
]);

/** Where each side of the classes root lives. */
const MACHINE_CLASSES = 'SOFTWARE\\Classes';
const USER_CLASSES = 'Software\\Classes';

/** The machine's environment variables, which a session's programs start with. */
export const MACHINE_ENVIRONMENT =
    'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';

/**
 * @typedef {Object} RegistryValue
 * @property {string} name   As the writer spelled it; lookups ignore its case.
 * @property {number} type
 * @property {Uint8Array} data
 * @property {boolean} [furnished]  Put there as the machine's default, and
 *     not written since: what an installation's registry replaces.
 */

/**
 * A key as the hive stores it.
 *
 * @typedef {Object} RegistryNode
 * @property {string} name
 * @property {Map<string, RegistryNode>} keys      Keyed by folded name.
 * @property {Map<string, RegistryValue>} values  Keyed by folded name.
 * @property {string} keyClass  The class string RegCreateKeyEx was given, "" for none.
 */

/**
 * A key reached through HKEY_CLASSES_ROOT: a path under the classes, looked up
 * on both sides whenever it is used, so a key one side gains or loses after it
 * was opened is seen through a handle already held.
 *
 * @typedef {Object} ClassesKey
 * @property {'classes'} view
 * @property {string} name
 * @property {string[]} path
 */

/** @typedef {RegistryNode | ClassesKey} RegistryKey */

/**
 * @typedef {Object} StoredValue
 * @property {string} name
 * @property {number} type
 * @property {number[]} data
 */

/**
 * @typedef {Object} StoredKey
 * @property {string} name
 * @property {StoredValue[]} values
 * @property {StoredKey[]} keys
 */

/** @param {string} name @returns {RegistryNode} */
function makeKey(name){
    return { name, keys: new Map(), values: new Map(), keyClass: '' };
}

/**
 * A key outside every root: the tree RegLoadAppKey opens a hive file as,
 * which no path from a root reaches.
 *
 * @returns {RegistryNode}
 */
export function detachedKey(){
    return makeKey('');
}

/**
 * Splits a subkey path. A leading or trailing separator is tolerated because
 * guest code builds these paths by concatenation and often leaves one behind.
 *
 * @param {string | null | undefined} path
 * @returns {string[]}
 */
function segments(path){
    if (typeof path !== 'string')
    {
        return [];
    }
    const parts = path.split('\\');
    const empty = parts.indexOf('');
    if (empty >= 0)
    {
        let count = empty;
        for (let i = empty + 1; i < parts.length; i++)
        {
            if (parts[i].length > 0)
            {
                parts[count++] = parts[i];
            }
        }
        parts.length = count;
    }
    return parts;
}

/**
 * String data is stored the way a reader expects to find it: REG_SZ ends in one
 * NUL, REG_MULTI_SZ in two. Guests that pass `strlen` as the byte count are
 * common enough that fixing the terminator here beats handing back a string
 * whose end nobody can find. Data of no bytes at all stays that: advapi32's
 * registry tests set a REG_SZ of zero bytes and read zero bytes back.
 *
 * @param {number} type @param {Uint8Array} data
 * @returns {Uint8Array}
 */
function terminate(type, data){
    if (!STRING_TYPES.has(type) || data.length === 0)
    {
        return data;
    }
    const wanted = type === REG_MULTI_SZ ? 2 : 1;
    let present = 0;
    while (present < wanted && data[data.length - 1 - present] === 0)
    {
        present++;
    }
    if (present === wanted)
    {
        return data;
    }
    const padded = new Uint8Array(data.length + (wanted - present));
    padded.set(data);
    return padded;
}

/** Not spread: that makes an object for each byte. @param {Uint8Array} bytes */
function numbersOf(bytes){
    const numbers = new Array(bytes.length);
    for (let at = 0; at < bytes.length; at++)
    {
        numbers[at] = bytes[at];
    }
    return numbers;
}

/** @param {RegistryNode} key @returns {StoredKey} */
function keyToJSON(key){
    return {
        name: key.name,
        ...key.keyClass ? { keyClass: key.keyClass } : {},
        values: [...key.values.values()].map(value=>({
            name: value.name,
            type: value.type,
            data: numbersOf(value.data),
            ...value.furnished ? { furnished: true } : {},
        })),
        keys: [...key.keys.values()].map(keyToJSON),
    };
}

/** @param {any} stored @returns {RegistryNode} */
function keyFromJSON(stored){
    const key = makeKey(stored?.name ?? '');
    key.keyClass = stored?.keyClass ?? '';
    for (const value of stored?.values ?? [])
    {
        const name = value?.name ?? '';
        key.values.set(foldName(name), {
            name,
            type: value?.type >>> 0,
            data: Uint8Array.from(value?.data ?? []),
            ...value?.furnished === true ? { furnished: true } : {},
        });
    }
    for (const child of stored?.keys ?? [])
    {
        key.keys.set(foldName(child?.name ?? ''), keyFromJSON(child));
    }
    return key;
}

/**
 * @typedef {Object} MachineKey
 * @property {number} root
 * @property {string} path
 * @property {Record<string, string | number | Uint8Array>} [values]
 *     Text is REG_SZ, a number REG_DWORD, bytes REG_BINARY.
 * @property {readonly string[]} [owned]
 *     Values that describe the machine rather than anything a program chose:
 *     written from `values` whenever the machine's keys are put in place, and
 *     removed when `values` has none, so a hive kept from a run under another
 *     Windows describes this one.
 * @property {readonly string[]} [subkeys]
 *     The keys under it, and no others: one past them is removed whenever the
 *     machine's keys are put in place, so a hive kept from a run on more
 *     processors describes this one.
 */

/** @typedef {import('../kernel32/versions.js').WindowsVersion} WindowsVersion */

/**
 * Where the shell keeps its folders, by the names the registry lists them
 * under. One table, because a program reads the same folder two ways -- the
 * registry value and the shell's own call -- and compares what it got.
 *
 * Windows Vista moved them: the profile from `Documents and Settings` to
 * `Users`, a roaming and a local `AppData` in it, and what every user shares
 * to `ProgramData` and `Users\Public`.
 *
 * A 64-bit Windows keeps its 32-bit programs in `Program Files (x86)`: a
 * 32-bit process's program folder is that one, a 64-bit one's `Program
 * Files`, and either names the 32-bit one and the 32-bit system folder
 * (SysWOW64) as the X86 folders, and the 64-bit program folder as the 64 ones
 * (CSIDL_PROGRAM_FILESX86, the ProgramW6432 variable). On a 32-bit Windows they
 * are all the one folder.
 *
 * @param {WindowsVersion} [windows]
 * @param {{ machine64?: boolean, long?: boolean }} [process]  a 64-bit Windows, and a
 *     64-bit process on it
 * @returns {Readonly<Record<string, string>>}
 */
export function shellFolders(windows = windowsVersion(), { machine64 = false, long = false } = {}){
    const { user, allUsers, public: shared } = windows.profiles;
    const native = 'C:\\Program Files';
    const narrow = machine64 ? 'C:\\Program Files (x86)' : native;
    const own = machine64 && !long ? narrow : native;
    const machine = {
        Fonts: 'C:\\WINDOWS\\Fonts',
        Windows: 'C:\\WINDOWS',
        System: 'C:\\WINDOWS\\system32',
        SystemX86: machine64 ? 'C:\\WINDOWS\\SysWOW64' : 'C:\\WINDOWS\\system32',
        ProgramFiles: own,
        CommonFiles: `${own}\\Common Files`,
        ProgramFilesX86: narrow,
        CommonFilesX86: `${narrow}\\Common Files`,
        ProgramFiles64: native,
        CommonFiles64: `${native}\\Common Files`,
    };
    if (shared === null)
    {
        return Object.freeze({
            Desktop: `${user}\\Desktop`,
            Programs: `${user}\\Start Menu\\Programs`,
            'Start Menu': `${user}\\Start Menu`,
            Startup: `${user}\\Start Menu\\Programs\\Startup`,
            Personal: `${user}\\My Documents`,
            AppData: `${user}\\Application Data`,
            'Local AppData': `${user}\\Local Settings\\Application Data`,
            Profile: user,
            'Common Desktop': `${allUsers}\\Desktop`,
            'Common Programs': `${allUsers}\\Start Menu\\Programs`,
            'Common Start Menu': `${allUsers}\\Start Menu`,
            'Common Startup': `${allUsers}\\Start Menu\\Programs\\Startup`,
            'Common Documents': `${allUsers}\\Documents`,
            'Common AppData': `${allUsers}\\Application Data`,
            ...machine,
        });
    }
    const roaming = `${user}\\AppData\\Roaming`;
    const menu = `${roaming}\\Microsoft\\Windows\\Start Menu`;
    const commonMenu = `${allUsers}\\Microsoft\\Windows\\Start Menu`;
    return Object.freeze({
        Desktop: `${user}\\Desktop`,
        Programs: `${menu}\\Programs`,
        'Start Menu': menu,
        Startup: `${menu}\\Programs\\Startup`,
        Personal: `${user}\\Documents`,
        AppData: roaming,
        'Local AppData': `${user}\\AppData\\Local`,
        Profile: user,
        'Common Desktop': `${shared}\\Desktop`,
        'Common Programs': `${commonMenu}\\Programs`,
        'Common Start Menu': commonMenu,
        'Common Startup': `${commonMenu}\\Programs\\Startup`,
        'Common Documents': `${shared}\\Documents`,
        'Common AppData': allUsers,
        ...machine,
    });
}

/**
 * The directories a Windows's shell folders need on the volume, each parent
 * before its children: every folder the registry and SHGetFolderPath name --
 * the user's, the shared and the public profile's, and the machine's own, the
 * fonts folder among them -- and the directories that hold them. A setup
 * copies into a folder it was told of without making it first, and a folder
 * promised and absent fails that copy. A 64-bit Windows has both program
 * folders and both system folders.
 *
 * @param {WindowsVersion} [windows] @param {boolean} [machine64]
 * @returns {string[]}
 */
export function shellFolderDirectories(windows = windowsVersion(), machine64 = false){
    /** @type {Set<string>} */
    const directories = new Set();
    for (const folder of Object.values(shellFolders(windows, { machine64 })))
    {
        const parts = folder.split('\\');
        for (let depth = 2; depth <= parts.length; depth++)
        {
            directories.add(parts.slice(0, depth).join('\\'));
        }
    }
    return [...directories];
}

/** Where Windows lists its profiles, by the SID of the account each belongs to. */
export const PROFILE_LIST = 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList';

/** The SID services run as, LocalSystem, whose profile lives in the system folder. */
const LOCAL_SYSTEM_SID = 'S-1-5-18';

/**
 * The profile list of a Windows, as its setup leaves it: the folders profiles
 * are made in (XP's `Documents and Settings`, Vista's `Users` beside
 * `ProgramData` and the public profile), and one key for each account with a
 * profile - the user's, its folder the shell's `Profile`, and LocalSystem's.
 *
 * @param {WindowsVersion} windows
 * @param {Readonly<Record<string, string>>} folders  `shellFolders(windows)`
 * @returns {MachineKey[]}
 */
const profileKeys = (windows, folders)=>{
    const { user, allUsers, public: shared } = windows.profiles;
    const directory = user.slice(0, user.lastIndexOf('\\'));
    return [
        { root: HKEY_LOCAL_MACHINE, path: PROFILE_LIST, values: shared === null
            ? { ProfilesDirectory: directory, DefaultUserProfile: 'Default User',
                AllUsersProfile: allUsers.slice(allUsers.lastIndexOf('\\') + 1) }
            : { ProfilesDirectory: directory, Default: `${directory}\\Default`,
                Public: shared, ProgramData: allUsers } },
        { root: HKEY_LOCAL_MACHINE, path: `${PROFILE_LIST}\\${USER_SID_TEXT}`,
            values: { ProfileImagePath: folders.Profile, Flags: 0, State: 0 } },
        { root: HKEY_LOCAL_MACHINE, path: `${PROFILE_LIST}\\${LOCAL_SYSTEM_SID}`,
            values: { ProfileImagePath: `${folders.System}\\config\\systemprofile`, Flags: 12,
                State: 0 } },
    ];
};

/** What NT 4, 2000 and XP keep in CurrentBuild; Vista put the build number there. */
const OBSOLETE_BUILD = '1.511.1 () (Obsolete data - do not use)';

/** Every value of the Windows NT version key that describes the version. */
const VERSION_VALUES = Object.freeze(['CurrentVersion', 'CurrentBuildNumber', 'CurrentBuild',
    'CSDVersion', 'ProductName', 'CurrentMajorVersionNumber', 'CurrentMinorVersionNumber',
    'DisplayVersion', 'ReleaseId', 'UBR']);

/**
 * The Windows NT version key's description of a Windows. Windows 10 leaves
 * CurrentVersion at 6.3, where programs that parse it expect to find a
 * number they know, and says 10.0 in two DWORDs of its own, beside the name of
 * its release and the revision of its last update; a Windows with no service
 * pack has no CSDVersion.
 *
 * @param {WindowsVersion} windows
 * @returns {Record<string, string | number>}
 */
const versionValues = windows=>({
    CurrentVersion: windows.major >= 10 ? '6.3' : `${windows.major}.${windows.minor}`,
    CurrentBuildNumber: String(windows.build),
    CurrentBuild: windows.major >= 6 ? String(windows.build) : OBSOLETE_BUILD,
    ...windows.csdVersion === '' ? {} : { CSDVersion: windows.csdVersion },
    ProductName: windows.productName,
    ...windows.major >= 10
        ? { CurrentMajorVersionNumber: windows.major, CurrentMinorVersionNumber: windows.minor }
        : {},
    ...windows.release === null ? {} : {
        DisplayVersion: windows.release.displayVersion,
        ReleaseId: windows.release.releaseId,
        UBR: windows.release.ubr,
    },
});

/**
 * The DirectX this machine has, as its own setup library reads it back: 9.0c,
 * the newest of the interfaces the drawing layer answers for.
 */
export const DIRECTX_VERSION = '4.09.00.0904';

/**
 * The same DirectX by the name its release went by, 9.0c, in the three parts
 * DxDiag reports: an installer that asks it compares the letter too, since
 * 9.0, 9.0b and 9.0c share a major and a minor.
 */
const DIRECTX_RELEASE = Object.freeze({ major: 9, minor: 0, letter: 'c' });

/**
 * @typedef {Object} DirectXRelease
 * @property {string} version  As the setup library reads it back.
 * @property {number} major    And as DxDiag names the release.
 * @property {number} minor
 * @property {string} letter   A space where the release had none.
 */

/**
 * The releases a bottle's graphics choice may make the machine report, by
 * major version: 7.0, 8.1 and the default 9.0c.
 *
 * @type {Readonly<Record<'7' | '8' | '9', DirectXRelease>>}
 */
export const DIRECTX_RELEASES = Object.freeze({
    7: Object.freeze({ version: '4.07.00.0700', major: 7, minor: 0, letter: ' ' }),
    8: Object.freeze({ version: '4.08.01.0881', major: 8, minor: 1, letter: ' ' }),
    9: Object.freeze({ version: DIRECTX_VERSION, ...DIRECTX_RELEASE }),
});

/**
 * InstalledVersion's eight bytes for a version string: the minor in the first
 * dword and the release and build in the second, each pair of the build's
 * digits a byte read as hex -- 4.09.00.0904 is 00 00 00 09 00 00 09 04.
 *
 * @param {string} version
 * @returns {Uint8Array}
 */
function installedVersionOf(version){
    const [, minor, release, build] = version.split('.');
    return Uint8Array.of(0, 0, 0, Number(minor), 0, Number(release),
        parseInt(build.slice(0, 2), 16), parseInt(build.slice(2), 16));
}

/**
 * @param {Readonly<Record<string, string>>} table @param {string[]} names
 * @returns {Record<string, string>}
 */
const pick = (table, names)=>Object.fromEntries(names.map(name=>[name, table[name]]));

/** Where the kernel describes the processors, a key for each. */
const PROCESSORS_KEY = 'HARDWARE\\DESCRIPTION\\System\\CentralProcessor';

/**
 * Services Windows XP's setup installs, among them the ones a program is
 * found asking for -- the print spooler, the event log, the task scheduler,
 * WMI, and the Windows Installer, Automatic Updates and BITS a setup checks
 * for -- with the values the service control manager keeps: sharing a
 * process (0x20) or with one of their own (0x10), started automatically
 * (2), errors logged (1), running as the system, in the host XP runs them in.
 */
const BUILT_IN_SERVICES = Object.freeze([
    { name: 'AudioSrv', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs',
        DisplayName: 'Windows Audio', ObjectName: 'LocalSystem', Group: 'AudioGroup' } },
    { name: 'Dhcp', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs',
        DisplayName: 'DHCP Client', ObjectName: 'LocalSystem', Group: 'TDI' } },
    { name: 'Dnscache', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k NetworkService',
        DisplayName: 'DNS Client', ObjectName: 'LocalSystem', Group: 'TDI' } },
    { name: 'Eventlog', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\services.exe',
        DisplayName: 'Event Log', ObjectName: 'LocalSystem', Group: 'Event log' } },
    { name: 'LanmanWorkstation', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs',
        DisplayName: 'Workstation', ObjectName: 'LocalSystem', Group: 'NetworkProvider' } },
    { name: 'PlugPlay', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\services.exe',
        DisplayName: 'Plug and Play', ObjectName: 'LocalSystem', Group: 'PlugPlay' } },
    { name: 'RpcSs', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k rpcss',
        DisplayName: 'Remote Procedure Call (RPC)', ObjectName: 'LocalSystem',
        Group: 'COM Infrastructure' } },
    { name: 'Schedule', values: { Type: 0x120, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs',
        DisplayName: 'Task Scheduler', ObjectName: 'LocalSystem', Group: 'SchedulerGroup' } },
    { name: 'Spooler', values: { Type: 0x110, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\spoolsv.exe',
        DisplayName: 'Print Spooler', ObjectName: 'LocalSystem', Group: 'SpoolerGroup' } },
    { name: 'Themes', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs',
        DisplayName: 'Themes', ObjectName: 'LocalSystem', Group: 'UIGroup' } },
    { name: 'BITS', values: { Type: 0x20, Start: 3, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs',
        DisplayName: 'Background Intelligent Transfer Service', ObjectName: 'LocalSystem' } },
    { name: 'msiserver', values: { Type: 0x10, Start: 3, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\msiexec.exe /V',
        DisplayName: 'Windows Installer', ObjectName: 'LocalSystem' } },
    { name: 'W32Time', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs',
        DisplayName: 'Windows Time', ObjectName: 'LocalSystem' } },
    { name: 'winmgmt', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs',
        DisplayName: 'Windows Management Instrumentation', ObjectName: 'LocalSystem' } },
    { name: 'wuauserv', values: { Type: 0x20, Start: 2, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\system32\\svchost.exe -k netsvcs',
        DisplayName: 'Automatic Updates', ObjectName: 'LocalSystem' } },
]);

/**
 * The services Windows Vista added that a setup asks after: the modules
 * installer, which installs a system's updates and components and which the
 * .NET Framework 4.5 and later setups expect on a machine of 6.0 or later.
 */
const VISTA_SERVICES = Object.freeze([
    { name: 'TrustedInstaller', values: { Type: 0x10, Start: 3, ErrorControl: 1,
        ImagePath: 'C:\\WINDOWS\\servicing\\TrustedInstaller.exe',
        DisplayName: 'Windows Modules Installer', ObjectName: 'LocalSystem' } },
]);

/**
 * The cryptographic providers Windows XP SP3 has, by name and type, and each
 * type's name and default provider, as its setup registers them: what
 * CryptAcquireContext, CryptEnumProviders and CryptGetDefaultProvider read.
 */
const CRYPTO_PROVIDERS = Object.freeze([
    ['Microsoft Base Cryptographic Provider v1.0', 1, 'rsaenh.dll'],
    ['Microsoft Base DSS and Diffie-Hellman Cryptographic Provider', 13, 'dssenh.dll'],
    ['Microsoft Base DSS Cryptographic Provider', 3, 'dssenh.dll'],
    ['Microsoft DH SChannel Cryptographic Provider', 18, 'dssenh.dll'],
    ['Microsoft Enhanced Cryptographic Provider v1.0', 1, 'rsaenh.dll'],
    ['Microsoft Enhanced DSS and Diffie-Hellman Cryptographic Provider', 13, 'dssenh.dll'],
    ['Microsoft Enhanced RSA and AES Cryptographic Provider', 24, 'rsaenh.dll'],
    ['Microsoft RSA SChannel Cryptographic Provider', 12, 'rsaenh.dll'],
    ['Microsoft Strong Cryptographic Provider', 1, 'rsaenh.dll'],
]);
const CRYPTO_PROVIDER_TYPES = Object.freeze([
    [1, 'RSA Full (Signature and Key Exchange)', 'Microsoft Strong Cryptographic Provider'],
    [3, 'DSS Signature', 'Microsoft Base DSS Cryptographic Provider'],
    [12, 'RSA SChannel', 'Microsoft RSA SChannel Cryptographic Provider'],
    [13, 'DSS Signature with Diffie-Hellman Key Exchange',
        'Microsoft Enhanced DSS and Diffie-Hellman Cryptographic Provider'],
    [18, 'Diffie-Hellman SChannel', 'Microsoft DH SChannel Cryptographic Provider'],
    [24, 'RSA Full and AES', 'Microsoft Enhanced RSA and AES Cryptographic Provider'],
]);

/** The in-process COM classes the system libraries serve, by CLSID. */
const IN_PROCESS_CLASSES = Object.freeze([
    { clsid: '{47D4D946-62E8-11CF-93BC-444553540000}', library: 'dsound.dll' }, // DirectSound
    { clsid: '{3901CC3F-84B5-4FA4-BA35-AA8172B8A09B}', library: 'dsound.dll' }, // DirectSound8
    { clsid: '{B0210780-89CD-11D0-AF08-00A0C925CD16}', library: 'dsound.dll' }, // Capture
    { clsid: '{E4BCAC13-7F99-4908-9A8E-74E3BF24B6E1}', library: 'dsound.dll' }, // Capture8
    { clsid: '{FEA4300C-7959-4147-B26A-2377B9E7A91D}', library: 'dsound.dll' }, // FullDuplex
    { clsid: '{D7B70EE0-4340-11CF-B063-0020AFC2CD35}', library: 'ddraw.dll' }, // DirectDraw
    { clsid: '{3C305196-50DB-11D3-9CFE-00C04FD930C5}', library: 'ddraw.dll' }, // DirectDraw7
    { clsid: '{25E609E0-B259-11CF-BFC7-444553540000}', library: 'dinput.dll' }, // DirectInput
    { clsid: '{25E609E4-B259-11CF-BFC7-444553540000}', library: 'dinput8.dll' }, // DirectInput8
]);

/** The Active Scripting engines Windows Script installs, and the names each answers to. */
const SCRIPT_ENGINES = Object.freeze([
    { clsid: '{F414C260-6AC0-11CF-B6D1-00AA00BBBB58}',
        progIds: ['JScript', 'JavaScript', 'ECMAScript', 'LiveScript'] },
    { clsid: '{B54F3741-5B07-11CF-A4B0-00AA004A55E8}', progIds: ['VBScript', 'VBS'] },
]);

/**
 * OLE Automation's picture and font, by the names oleaut32's setup registers
 * for them: CLSIDFromProgID("StdPicture") is how a program, or shlwapi's
 * CLSIDFromProgIDWrap, finds the class.
 */
const AUTOMATION_OBJECTS = Object.freeze([
    { clsid: '{0BE35204-8F91-11CE-9DE3-00AA004BB851}', progIds: ['StdPicture'] },
    { clsid: '{0BE35203-8F91-11CE-9DE3-00AA004BB851}', progIds: ['StdFont'] },
]);

/** What a setup asks for by name, from the Windows that has it on (`library-code.js`). */
const SETUP_CLASSES = Object.freeze([
    { clsid: '{304CE942-6E39-40D8-943A-B913C40C9CD4}', progIds: ['HNetCfg.FwMgr'], since: 5.1 },
    { clsid: '{EC9846B3-2762-4A6B-A214-6ACB603462D2}',
        progIds: ['HNetCfg.FwAuthorizedApplication'], since: 5.1 },
    { clsid: '{0CA545C6-37AD-4A6C-BF92-9F7610067EF5}', progIds: ['HNetCfg.FwOpenPort'],
        since: 5.1 },
    { clsid: '{9A5EA990-3034-4D6F-9128-01F3C61022BC}',
        progIds: ['gameux.GameExplorer.1', 'gameux.GameExplorer'], since: 6 },
]);

/**
 * devenum's device moniker, by the name MkParseDisplayName reads off
 * "@device:..." to find the class that parses the rest.
 */
const DEVICE_MONIKER = Object.freeze([
    { clsid: '{4315D437-5B8C-11D0-BD3B-00A0C911CE86}', progIds: ['device'] },
]);

/**
 * The keys and values every Windows installation carries before any program
 * has run, as far as a program of the era asks for them: where programs go,
 * where the shared-library counts live, where an installer registers what it
 * put there, where the shell keeps its folders and which Windows this is. An
 * installer opens these without creating them and takes a missing one for a
 * broken machine.
 *
 * Every string is stored as REG_SZ; a path is what this machine's volume
 * actually holds, so what a program reads here it can then open.
 *
 * @param {WindowsVersion} windows
 * @param {DirectXRelease | undefined} directx  A bottle's own; undefined, 9.0c.
 * @param {{ count: number, mhz: number, name: string }} processors  How many
 *     processors the machine has, their speed and their name.
 * @param {boolean} [machine64]  a 64-bit Windows, with both views' program folders
 * @returns {readonly MachineKey[]}
 */
const machineKeys = (windows, directx, processors, machine64 = false)=>{
    const numbers = Array.from({ length: processors.count }, (_, index)=>String(index));
    const folders = shellFolders(windows, { machine64, long: true });
    const userFolders = pick(folders, ['Desktop', 'Programs', 'Start Menu', 'Startup',
        'Personal', 'AppData', 'Local AppData', 'Fonts']);
    const commonFolders = pick(folders, ['Common Desktop', 'Common Programs',
        'Common Start Menu', 'Common Startup', 'Common Documents']);
    const windowsKey = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion';
    return Object.freeze(/** @type {MachineKey[]} */ ([
        { root: HKEY_LOCAL_MACHINE, path: MACHINE_CLASSES },
        // The class root's own subtrees, there on every machine before any server
        // registers: a COM server registering itself opens CLSID, and one that
        // finds it missing takes the registry for broken and gives up.
        ...['CLSID', 'Interface', 'TypeLib', 'AppID'].map(name=>
            ({ root: HKEY_LOCAL_MACHINE, path: `${MACHINE_CLASSES}\\${name}` })),
        // The classes a system library serves in process, as their setup
        // registers them: CoCreateInstance finds the library here and asks its
        // DllGetClassObject for the class, which is how a program that never
        // calls DirectSoundCreate makes a DirectSound object.
        ...IN_PROCESS_CLASSES.map(({ clsid, library })=>({
            root: HKEY_LOCAL_MACHINE,
            path: `${MACHINE_CLASSES}\\CLSID\\${clsid}\\InprocServer32`,
            values: { '': library, ThreadingModel: 'Both' },
        })),
        // The script engines' names, MSXML's documents' and OLE Automation's
        // picture and font, which CLSIDFromProgID reads for a host that asks
        // for "JScript", "Msxml2.DOMDocument" or "StdPicture" by name; the
        // classes themselves are served by the engine.
        ...[...SCRIPT_ENGINES, ...DOCUMENT_CLASSES, ...DEVICE_MONIKER, ...AUTOMATION_OBJECTS,
            ...SETUP_CLASSES.filter(({ since })=>since <= windowsNumber(windows))]
            .flatMap(({ clsid, progIds })=>[
                { root: HKEY_LOCAL_MACHINE, path: `${MACHINE_CLASSES}\\CLSID\\${clsid}\\ProgID`,
                    values: { '': progIds[0] } },
                ...progIds.map(progId=>({ root: HKEY_LOCAL_MACHINE,
                    path: `${MACHINE_CLASSES}\\${progId}\\CLSID`, values: { '': clsid } })),
            ]),
        // Windows Installer's file types, as it registers them: a setup that
        // opens a package with ShellExecuteEx gets msiexec.
        ...[['.msi', 'Msi.Package'], ['.msp', 'Msi.Patch']].map(([extension, type])=>({
            root: HKEY_LOCAL_MACHINE, path: `${MACHINE_CLASSES}\\${extension}`,
            values: { '': type } })),
        ...[['Msi.Package', 'Open', '/i'], ['Msi.Package', 'Repair', '/f'],
            ['Msi.Package', 'Uninstall', '/x'], ['Msi.Patch', 'Open', '/p']]
            .map(([type, verb, option])=>({ root: HKEY_LOCAL_MACHINE,
                path: `${MACHINE_CLASSES}\\${type}\\shell\\${verb}\\command`,
                values: { '': `"${folders.Windows}\\system32\\msiexec.exe" ${option} "%1" %*` } })),
        { root: HKEY_LOCAL_MACHINE, path: windowsKey, values: {
            ProgramFilesDir: folders.ProgramFiles64,
            ProgramFilesPath: folders.ProgramFiles64,
            CommonFilesDir: folders.CommonFiles64,
            ...machine64 ? programFolders64(folders) : {},
            SystemRoot: folders.Windows,
            MediaPath: 'C:\\WINDOWS\\Media',
        } },
        // The 32-bit view's own, as a 64-bit Windows writes it: its program
        // folders are the 32-bit ones, which the redirection puts it under.
        ...machine64 ? [{ root: HKEY_LOCAL_MACHINE,
            path: `SOFTWARE\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion`, values: {
                ProgramFilesDir: folders.ProgramFilesX86,
                ProgramFilesPath: folders.ProgramFilesX86,
                CommonFilesDir: folders.CommonFilesX86,
                ...programFolders64(folders),
                SystemRoot: folders.Windows,
                MediaPath: 'C:\\WINDOWS\\Media',
            } }] : [],
        // The browser and the player the release ships, as their own setups
        // record them: what a setup reads beside the files' versions, which
        // say the same (version/functions.js).
        ...windows.components ? [
            { root: HKEY_LOCAL_MACHINE, path: 'SOFTWARE\\Microsoft\\Internet Explorer',
                values: { Version: windows.components.internetExplorer } },
            { root: HKEY_LOCAL_MACHINE,
                path: 'SOFTWARE\\Microsoft\\MediaPlayer\\PlayerUpgrade',
                values: { PlayerVersion: windows.components.mediaPlayer.replaceAll('.', ',') } },
        ] : [],
        { root: HKEY_LOCAL_MACHINE, path: `${windowsKey}\\SharedDLLs` },
        { root: HKEY_LOCAL_MACHINE, path: `${windowsKey}\\Setup` },
        { root: HKEY_LOCAL_MACHINE, path: `${windowsKey}\\Uninstall` },
        { root: HKEY_LOCAL_MACHINE, path: `${windowsKey}\\App Paths` },
        { root: HKEY_LOCAL_MACHINE, path: `${windowsKey}\\Run` },
        { root: HKEY_LOCAL_MACHINE, path: `${windowsKey}\\RunOnce` },
        { root: HKEY_LOCAL_MACHINE,
            path: `${windowsKey}\\Explorer\\Shell Folders`,
            values: commonFolders, owned: Object.keys(commonFolders) },
        { root: HKEY_LOCAL_MACHINE, path: 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion',
            values: {
                ...versionValues(windows),
                SystemRoot: 'C:\\WINDOWS',
                PathName: 'C:\\WINDOWS',
            },
            owned: VERSION_VALUES },
        // The profiles the machine keeps, under the account that owns each:
        // the user's, by its SID (the token's), and the system's, which
        // services run as. A program that keeps its settings by user looks
        // its user up here, the profile's folder by the SID its token gives,
        // and finds no profile on a machine without the key.
        ...profileKeys(windows, folders),
        // The video codecs Windows installs, as the compressor manager finds
        // them (msvfw32/icm.js): a codec a game installs is a value beside them.
        { root: HKEY_LOCAL_MACHINE,
            path: 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Drivers32',
            values: { 'vidc.cvid': 'iccvid.dll', 'vidc.mrle': 'msrle32.dll',
                'vidc.msvc': 'msvidc32.dll' } },
        { root: HKEY_LOCAL_MACHINE, path: 'SYSTEM\\CurrentControlSet\\Control\\Session Manager' },
        // The system Path a fresh install sets, which an installer adds its
        // own folder to (Windows Installer's Environment table, `[~];...`).
        { root: HKEY_LOCAL_MACHINE, path: MACHINE_ENVIRONMENT, values: {
            Path: [`${folders.Windows}\\system32`, folders.Windows,
                `${folders.Windows}\\System32\\Wbem`].join(';'),
        } },
        // The services every Windows XP machine has installed, as its setup
        // registers them: the service control manager lists them, a program
        // asks for one by name -- the spooler, to learn whether it may print --
        // and the event log's logs are its subkeys, each source a key under
        // its log.
        ...[...BUILT_IN_SERVICES, ...windows.major >= 6 ? VISTA_SERVICES : []]
            .map(({ name, values })=>({ root: HKEY_LOCAL_MACHINE,
                path: `SYSTEM\\CurrentControlSet\\Services\\${name}`, values })),
        // Where the .NET Framework's runtimes are, which Windows 7 and later
        // write with the shim they carry (mscoree, A247): the shim and its
        // implementation look under it, and the Framework 4's setup there
        // leaves it as it found it.
        // A 64-bit Windows's 64-bit view names Framework64, its 32-bit view
        // Framework.
        ...windows.major >= 6 ? [{ root: HKEY_LOCAL_MACHINE,
            path: 'SOFTWARE\\Microsoft\\.NETFramework',
            values: { InstallRoot: `${folders.Windows}\\Microsoft.NET\\Framework`
                + `${machine64 ? '64' : ''}\\` } },
        ...machine64 ? [{ root: HKEY_LOCAL_MACHINE,
            path: 'SOFTWARE\\Wow6432Node\\Microsoft\\.NETFramework',
            values: { InstallRoot: `${folders.Windows}\\Microsoft.NET\\Framework\\` } }] : []]
            : [],
        ...CRYPTO_PROVIDERS.map(([name, type, image])=>({ root: HKEY_LOCAL_MACHINE,
            path: `SOFTWARE\\Microsoft\\Cryptography\\Defaults\\Provider\\${name}`,
            values: { Type: type, 'Image Path': image } })),
        ...CRYPTO_PROVIDER_TYPES.map(([type, typeName, name])=>({ root: HKEY_LOCAL_MACHINE,
            path: `SOFTWARE\\Microsoft\\Cryptography\\Defaults\\Provider Types\\Type ${
                String(type).padStart(3, '0')}`,
            values: { Name: name, TypeName: typeName } })),
        ...['Application', 'System', 'Security'].map(log=>({ root: HKEY_LOCAL_MACHINE,
            path: `SYSTEM\\CurrentControlSet\\Services\\Eventlog\\${log}`,
            values: { File: `%SystemRoot%\\system32\\config\\${log.slice(0, 6)}.Evt` } })),
        // What the kernel wrote about each processor it found, alike: the
        // identifier is the emulated CPUID's family, model and stepping, the
        // speed the emulated counter's rate (`createHive`'s `processorMhz`),
        // and the name the engine gives itself (`processorName`). A program
        // reads the speed from here before it measures anything, and one that
        // finds no key reports a 0 MHz machine; one counts the keys.
        { root: HKEY_LOCAL_MACHINE, path: PROCESSORS_KEY, subkeys: numbers },
        ...numbers.map(number=>({ root: HKEY_LOCAL_MACHINE,
            path: `${PROCESSORS_KEY}\\${number}`,
            values: {
                Identifier: PROCESSOR_IDENTIFIER,
                VendorIdentifier: PROCESSOR.vendor,
                ProcessorNameString: processors.name,
                '~MHz': processors.mhz,
            } })),
        // The DirectX this machine has, in the two forms its own setup library
        // reads back: the version string, and the binary pair an older setup
        // library consults first. 9.0c, the newest of the interfaces the drawing
        // layer answers for, and every earlier one is inside it, so an installer
        // asking for 8.1 is satisfied. An installer that finds no version here
        // treats the machine as having none and installs the whole runtime over
        // the interfaces the drawing layer answers for.
        { root: HKEY_LOCAL_MACHINE, path: 'SOFTWARE\\Microsoft\\DirectX', values: {
            Version: (directx ?? DIRECTX_RELEASES[9]).version,
            InstalledVersion: installedVersionOf((directx ?? DIRECTX_RELEASES[9]).version),
            InstalledCount: 1,
            RC: 0,
        // A bottle's own release is put back at every start, over whatever a
        // setup wrote there: it describes the machine, as the Windows does.
        }, ...directx ? { owned: ['Version', 'InstalledVersion'] } : {} },
        { root: HKEY_CURRENT_USER, path: 'Software\\Microsoft\\Windows\\CurrentVersion\\Run' },
        { root: HKEY_CURRENT_USER,
            path: 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders',
            values: userFolders, owned: Object.keys(userFolders) },
        { root: HKEY_CURRENT_USER, path: 'Control Panel\\Desktop' },
        { root: HKEY_CURRENT_USER, path: USER_CLASSES },
    ]));
};

/** @param {string} text @returns {Uint8Array} eight-bit text with its terminator */
const sz = text=>{
    const bytes = new Uint8Array(text.length + 1);
    for (let at = 0; at < text.length; at++)
    {
        bytes[at] = text.charCodeAt(at) & 0xff;
    }
    return bytes;
};

/** @param {number} value @returns {Uint8Array} a little-endian DWORD */
const dwordBytes = value=>{
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
    return bytes;
};

/**
 * The node a path leads to from a node, or null where it stops.
 *
 * @param {RegistryNode | null | undefined} node @param {string[]} parts
 * @returns {RegistryNode | null}
 */
function walk(node, parts){
    let at = node ?? null;
    for (const part of parts)
    {
        at = at?.keys.get(foldName(part)) ?? null;
    }
    return at;
}

/**
 * Copies into a node what a saved tree has and the node does not, leaving
 * what the node already holds as it is - but for a machine default nothing
 * has written since, which the saved tree's value replaces.
 *
 * @param {RegistryNode} into @param {RegistryNode} from
 */
function mergeMissing(into, from, over = false){
    for (const [name, value] of from.values)
    {
        // A machine default nothing has written since is the installation's
        // to replace: an installer that adds its folder to the system Path.
        if (over || !into.values.has(name)
            || (into.values.get(name)?.furnished && !value.furnished))
        {
            into.values.set(name, value);
        }
    }
    for (const [name, child] of from.keys)
    {
        const present = into.keys.get(name);
        if (present)
        {
            mergeMissing(present, child, over);
        }
        else
        {
            into.keys.set(name, child);
        }
    }
}

/** @param {RegistryKey} key @returns {key is ClassesKey} */
const isClasses = key=>'view' in key;

/** @param {string[]} path @returns {ClassesKey} */
const classesKey = path=>({
    view: 'classes',
    name: path.length > 0 ? path[path.length - 1] : 'HKEY_CLASSES_ROOT',
    path,
});

/**
 * The machine's keys as a 64-bit Windows has them: each under HKLM\SOFTWARE
 * that WOW64 redirects is there in the 32-bit view too (`wow64-registry.js`),
 * as its setup writes it for its 32-bit programs - the classes the system
 * serves, the version keys a program reads.
 *
 * @param {readonly MachineKey[]} keys
 * @returns {readonly MachineKey[]}
 */
const bothViews = keys=>{
    // A key the machine writes into the 32-bit view itself keeps its own values.
    const own = new Set(keys.map(key=>key.path.toLowerCase()));
    return Object.freeze(keys.flatMap(key=>{
        if (key.root !== HKEY_LOCAL_MACHINE)
        {
            return [key];
        }
        const narrow = inView(HKEY_LOCAL_MACHINE, segments(key.path), 32)
            .join('\\');
        return narrow.toLowerCase() === key.path.toLowerCase() || own.has(narrow.toLowerCase())
            ? [key] : [key, { ...key, path: narrow }];
    }));
};

/**
 * The values a 64-bit Windows adds to its CurrentVersion key in both views:
 * where the 32-bit and the 64-bit programs go, whichever view reads them.
 *
 * @param {Readonly<Record<string, string>>} folders
 */
const programFolders64 = folders=>({
    'ProgramFilesDir (x86)': folders.ProgramFilesX86,
    'CommonFilesDir (x86)': folders.CommonFilesX86,
    ProgramW6432Dir: folders.ProgramFiles64,
    CommonW6432Dir: folders.CommonFiles64,
});

/**
 * Builds a hive: the predefined roots with the machine's own keys under
 * them (see machineKeys), and nothing a program has put there yet.
 *
 * Enumeration order is insertion order throughout, which is what makes an
 * index-based enumeration answer the same thing twice. Overwriting a value
 * leaves it where it was; only deleting and re-adding moves it to the end.
 *
 * @param {{ processorMhz?: number, processorName?: string, processors?: number,
 *     windows?: WindowsVersion, directx?: DirectXRelease, machine64?: boolean }} [options]
 *        `processorMhz` is the speed the processor keys report: the rate the
 *        engine's rdtsc advances at, which is the engine's to say.
 *        `processors` is how many there are: the run's executors, a key for
 *        each. `windows` is the Windows the machine's keys describe, `directx`
 *        the DirectX; absent, the defaults. `machine64`: a 64-bit Windows,
 *        whose machine keys are in both views (`bothViews`).
 */
export function createHive(
    { processorMhz = PROCESSOR.mhz, processorName = PROCESSOR_NAME, processors = 1,
        windows = windowsVersion(), directx, machine64 = false } = {},
)
{
    const native = machineKeys(windows, directx, {
        count: processorCount(processors),
        mhz: processorMhz,
        name: processorName,
    }, machine64);
    const furnishings = machine64 ? bothViews(native) : native;
    /** @type {Map<number, RegistryNode>} */
    const roots = new Map();

    /** The classes root itself: the same object every time it is asked for. */
    const CLASSES_ROOT = classesKey([]);

    /**
     * Whoever keeps the hive between runs. Told once per burst of changes and
     * on a microtask, so a program writing its settings one value at a time
     * costs one save rather than one per value, and nothing is announced from
     * inside the call that is still making the change.
     *
     * @type {(() => void)[]}
     */
    const listeners = [];
    let announcing = false;
    /**
     * Inside `asMachine`: what is written is the machine's own, as `furnish`
     * lays it - a value marked furnished, and no change announced. A layer
     * that lays the machine's keys when it is first asked for (setupapi's
     * device classes) does it there, so a session does not save a hive the
     * program never wrote.
     */
    let machineWrites = 0;
    /** Moves with every change, for a copy kept elsewhere to tell it has none. */
    let revision = 0;
    const changed = ()=>{
        revision++;
        if (announcing || machineWrites > 0 || listeners.length === 0)
        {
            return;
        }
        announcing = true;
        queueMicrotask(()=>{
            announcing = false;
            for (const listener of listeners)
            {
                listener();
            }
        });
    };

    /**
     * Puts the machine's own keys in place, adding what is missing and
     * leaving what is there: a hive restored from an earlier run keeps every
     * value a program wrote, and a key the program deleted comes back, as
     * it would on a machine whose registry was repaired. The values that
     * describe the machine itself are the exception, and are written over.
     *
     * @param {readonly MachineKey[]} [entries]  Which of the machine's keys.
     */
    const furnish = (entries = furnishings)=>{
        for (const entry of entries)
        {
            // HARDWARE is written by the kernel at every boot, not kept: a hive
            // restored from a run on another engine reports this one's speed.
            const volatile = entry.path.startsWith('HARDWARE\\');
            const values = entry.values ?? {};
            let node = /** @type {RegistryNode} */ (roots.get(entry.root));
            for (const part of segments(entry.path))
            {
                let next = node.keys.get(foldName(part));
                if (!next)
                {
                    next = makeKey(part);
                    node.keys.set(foldName(part), next);
                }
                node = next;
            }
            for (const name of entry.owned ?? [])
            {
                if (!Object.hasOwn(values, name))
                {
                    node.values.delete(foldName(name));
                }
            }
            if (entry.subkeys)
            {
                const kept = new Set(entry.subkeys.map(foldName));
                for (const name of [...node.keys.keys()])
                {
                    if (!kept.has(name))
                    {
                        node.keys.delete(name);
                    }
                }
            }
            for (const [name, value] of Object.entries(values))
            {
                if (volatile || !node.values.has(foldName(name)) || entry.owned?.includes(name))
                {
                    node.values.set(foldName(name), { furnished: true,
                        ...typeof value === 'number'
                            ? { name, type: REG_DWORD, data: dwordBytes(value) }
                            : value instanceof Uint8Array
                                ? { name, type: REG_BINARY, data: value }
                                : { name, type: REG_SZ, data: sz(value) } });
                }
            }
        }
    };

    const reset = ()=>{
        roots.clear();
        for (const [id, name] of ROOT_NAMES)
        {
            roots.set(id, makeKey(name));
        }
    };
    reset();
    furnish();

    /**
     * Walks to the parent of the last path segment, which is where both
     * creation and deletion have to act.
     *
     * @param {RegistryNode} key @param {string | null | undefined} path
     * @returns {{ parent: RegistryNode, name: string } | null}
     */
    const parentOf = (key, path)=>{
        const parts = segments(path);
        if (parts.length === 0)
        {
            return null;
        }
        let node = key;
        for (const part of parts.slice(0, -1))
        {
            const next = node.keys.get(foldName(part));
            if (!next)
            {
                return null;
            }
            node = next;
        }
        return { parent: node, name: parts[parts.length - 1] };
    };

    /**
     * The two keys a classes path stands for, either of which may be absent.
     *
     * @param {ClassesKey} key
     */
    const sidesOf = key=>({
        user: walk(roots.get(HKEY_CURRENT_USER), [...segments(USER_CLASSES), ...key.path]),
        machine: walk(roots.get(HKEY_LOCAL_MACHINE),
            [...segments(MACHINE_CLASSES), ...key.path]),
    });

    /**
     * Where a write through the classes root lands: the user's key when the
     * user has one, the machine's otherwise.
     *
     * @param {RegistryKey} key @returns {RegistryNode | null}
     */
    const writable = key=>{
        if (!isClasses(key))
        {
            return key;
        }
        const { user, machine } = sidesOf(key);
        return user ?? machine;
    };

    /**
     * @param {RegistryNode} key @param {string | null} [path]
     * @returns {{ key: RegistryNode, created: boolean }}
     */
    const createNode = (key, path, keyClass = '')=>{
        let node = key;
        let created = false;
        for (const part of segments(path))
        {
            let next = node.keys.get(foldName(part));
            if (!next)
            {
                next = makeKey(part);
                node.keys.set(foldName(part), next);
                created = true;
            }
            node = next;
        }
        // The class is the key's, set when it is first made; Windows keeps the
        // one an existing key already has and ignores a later create's.
        if (created && keyClass)
        {
            node.keyClass = keyClass;
        }
        if (created)
        {
            changed();
        }
        return { key: node, created };
    };

    /**
     * The key a key hangs from, and its name there: found by looking, since
     * a key does not point back. Null for a root, which hangs from nothing.
     *
     * @param {RegistryNode} key
     * @returns {{ parent: RegistryNode, name: string } | null}
     */
    const holderOf = key=>{
        const pending = [...roots.values()];
        while (pending.length > 0)
        {
            const node = /** @type {RegistryNode} */ (pending.pop());
            for (const child of node.keys.values())
            {
                if (child === key)
                {
                    return { parent: node, name: child.name };
                }
                pending.push(child);
            }
        }
        return null;
    };

    /**
     * @param {RegistryNode} key @param {string | null} [path]
     * @returns {'deleted' | 'missing' | 'has-subkeys'}
     */
    const removeNode = (key, path)=>{
        // No subkey named is the key itself, as RegDeleteKey(hKey, "") asks.
        const target = segments(path).length === 0 ? holderOf(key) : parentOf(key, path);
        if (!target)
        {
            return 'missing';
        }
        const doomed = target.parent.keys.get(foldName(target.name));
        if (!doomed)
        {
            return 'missing';
        }
        if (doomed.keys.size > 0)
        {
            return 'has-subkeys';
        }
        target.parent.keys.delete(foldName(target.name));
        changed();
        return 'deleted';
    };

    /**
     * What a list keyed by folded name holds on both sides of a classes key,
     * the user's first and the machine's only where the user has none.
     *
     * @template T
     * @param {ClassesKey} key
     * @param {(node: RegistryNode) => Map<string, T>} listOf
     * @returns {T[]}
     */
    const merged = (key, listOf)=>{
        const { user, machine } = sidesOf(key);
        const seen = new Map(user ? listOf(user) : []);
        for (const [name, entry] of machine ? listOf(machine) : [])
        {
            if (!seen.has(name))
            {
                seen.set(name, entry);
            }
        }
        return [...seen.values()];
    };

    const hive = {
        /**
         * @param {number} id
         * @returns {RegistryKey | null}
         */
        root(id){
            return (id >>> 0) === HKEY_CLASSES_ROOT ? CLASSES_ROOT : roots.get(id >>> 0) ?? null;
        },

        /**
         * Resolves a subkey path. An empty or absent path names the key itself,
         * which is how a caller reopens the key it already holds.
         *
         * @param {RegistryKey} key @param {string | null} [path]
         * @returns {RegistryKey | null}
         */
        open(key, path){
            const parts = segments(path);
            if (parts.length === 0)
            {
                return key;
            }
            if (isClasses(key))
            {
                const found = classesKey([...key.path, ...parts]);
                const { user, machine } = sidesOf(found);
                return user || machine ? found : null;
            }
            return walk(key, parts);
        },

        /**
         * Creates a subkey path, intermediate keys included. A key made
         * through the classes root that neither side has is the machine's,
         * which is where Windows stores it.
         *
         * @param {RegistryKey} key @param {string | null} [path]
         * @returns {{ key: RegistryKey, created: boolean }}
         */
        create(key, path, keyClass = ''){
            if (!isClasses(key))
            {
                return createNode(key, path, keyClass);
            }
            const parts = segments(path);
            if (parts.length === 0)
            {
                return { key, created: false };
            }
            const made = classesKey([...key.path, ...parts]);
            const { user, machine } = sidesOf(made);
            if (user || machine)
            {
                return { key: made, created: false };
            }
            const classes = createNode(/** @type {RegistryNode} */ (
                roots.get(HKEY_LOCAL_MACHINE)), MACHINE_CLASSES).key;
            createNode(classes, made.path.join('\\'));
            return { key: made, created: true };
        },

        /**
         * Deletes a subkey. One that has subkeys of its own is refused rather
         * than removed recursively -- NT's rule, and the reason a delete can
         * fail on a key that plainly exists. Through the classes root the
         * user's key goes first, and the machine's is what a second delete
         * finds.
         *
         * @param {RegistryKey} key @param {string | null} [path]
         * @returns {'deleted' | 'missing' | 'has-subkeys'}
         */
        remove(key, path){
            if (!isClasses(key))
            {
                return removeNode(key, path);
            }
            const parts = segments(path);
            // An empty subkey names the key itself, as RegDeleteKey(hKey, "")
            // asks: the delete reaches the real key the handle names, on the
            // user side or the machine's, not this merged view.
            const doomed = parts.length === 0 ? key : classesKey([...key.path, ...parts]);
            if (doomed.path.length === 0)
            {
                return 'missing';
            }
            const { user, machine } = sidesOf(doomed);
            const base = user
                ? walk(roots.get(HKEY_CURRENT_USER), segments(USER_CLASSES))
                : machine ? walk(roots.get(HKEY_LOCAL_MACHINE), segments(MACHINE_CLASSES)) : null;
            return base ? removeNode(base, doomed.path.join('\\')) : 'missing';
        },

        /**
         * @param {RegistryKey} key
         * @returns {string[]} subkey names, in enumeration order
         */
        subkeys(key){
            return (isClasses(key) ? merged(key, node=>node.keys) : [...key.keys.values()])
                .map(child=>child.name);
        },

        /**
         * A key's class string, the one RegCreateKeyEx was given. A key seen
         * through the classes root carries none of its own.
         *
         * @param {RegistryKey} key @returns {string}
         */
        classOf(key){
            return isClasses(key) ? '' : key.keyClass;
        },

        /**
         * The longest class string among a key's immediate subkeys, what
         * RegQueryInfoKey reports as the most room a class read could need.
         *
         * @param {RegistryKey} key @returns {number}
         */
        maxSubkeyClassLength(key){
            const children = isClasses(key) ? merged(key, node=>node.keys) : [...key.keys.values()];
            return children.reduce((most, child)=>Math.max(most, child.keyClass.length), 0);
        },

        /**
         * @param {RegistryKey} key
         * @returns {RegistryValue[]} in enumeration order
         */
        values(key){
            return isClasses(key) ? merged(key, node=>node.values) : [...key.values.values()];
        },

        /**
         * The unnamed default value is the one whose name is the empty string.
         *
         * @param {RegistryKey} key @param {string} name
         * @returns {RegistryValue | null}
         */
        getValue(key, name){
            if (isClasses(key))
            {
                const { user, machine } = sidesOf(key);
                const folded = foldName(name);
                return user?.values.get(folded) ?? machine?.values.get(folded) ?? null;
            }
            return key.values.get(foldName(name)) ?? null;
        },

        /**
         * @param {RegistryKey} key @param {string} name
         * @param {number} type @param {Uint8Array} data
         * @param {boolean} [exact]  The bytes as they are, as a program's
         *     RegSetValueEx stores them; without it a string the engine sets
         *     is kept terminated (`terminate`).
         * @param {'take'} [ownership]  The caller gives up its private array.
         * @returns {RegistryValue}
         */
        setValue(key, name, type, data, exact = false, ownership){
            // A padded string already has its own array. Otherwise keep a private
            // transfer or make a snapshot of bytes the caller can still change.
            const normalized = exact ? data : terminate(type >>> 0, data);
            const bytes = normalized !== data ? normalized
                : ownership === 'take' ? takeBytes(data) : ownedBytes(data);
            const value = { ...machineWrites > 0 ? { furnished: true } : {}, name,
                type: type >>> 0, data: bytes };
            const node = writable(key);
            // A classes key both sides have since deleted takes the value nowhere.
            if (node)
            {
                node.values.set(foldName(name), value);
                changed();
            }
            return value;
        },

        /**
         * Gives a subkey a new name beside its siblings; its values and
         * subkeys go with it, and every handle on it stays on it. Not
         * through the classes root, whose keys are two sides' at once.
         *
         * @param {RegistryKey} parent @param {string} name @param {string} to
         * @returns {'renamed' | 'missing' | 'taken'}
         */
        rename(parent, name, to){
            const node = isClasses(parent) ? null : parent.keys.get(foldName(name));
            if (!node || isClasses(parent))
            {
                return 'missing';
            }
            if (foldName(name) !== foldName(to) && parent.keys.has(foldName(to)))
            {
                return 'taken';
            }
            parent.keys.delete(foldName(name));
            node.name = to;
            parent.keys.set(foldName(to), node);
            changed();
            return 'renamed';
        },

        /**
         * Where a key hangs: its parent and its name there, looked for from
         * the roots, as a handle holds only the key. Null for a root, a key
         * outside every root, and one deleted since.
         *
         * @param {RegistryKey} key @returns {{ parent: RegistryKey, name: string } | null}
         */
        placeOf(key){
            if (isClasses(key))
            {
                return key.path.length === 0 ? null
                    : { parent: CLASSES_ROOT, name: key.path.join('\\') };
            }
            const pending = [...roots.values()];
            const seen = new Set();
            while (pending.length > 0)
            {
                const node = /** @type {RegistryNode} */ (pending.pop());
                if (seen.has(node))
                {
                    continue;
                }
                seen.add(node);
                for (const child of node.keys.values())
                {
                    if (child === key)
                    {
                        return { parent: node, name: child.name };
                    }
                    pending.push(child);
                }
            }
            return null;
        },

        /** @param {RegistryKey} key @param {string} name @returns {boolean} */
        deleteValue(key, name){
            const deleted = writable(key)?.values.delete(foldName(name)) ?? false;
            if (deleted)
            {
                changed();
            }
            return deleted;
        },

        /** Moves with every change and never with a restore. */
        revision: ()=>revision,

        /**
         * Runs `write` as the machine laying its own keys: each value written
         * is furnished, as `furnish` puts the machine's defaults, and no
         * change is announced for it. What it returns, it returns.
         *
         * @template T
         * @param {() => T} write
         * @returns {T}
         */
        asMachine(write){
            machineWrites++;
            try
            {
                return write();
            }
            finally
            {
                machineWrites--;
            }
        },

        /**
         * Asks to be told when the hive has changed. A restore is not a change.
         *
         * @param {() => void} listener
         * @returns {() => void} forgets the listener
         */
        onChanged(listener){
            listeners.push(listener);
            return ()=>{
                const at = listeners.indexOf(listener);
                if (at >= 0)
                {
                    listeners.splice(at, 1);
                }
            };
        },

        /**
         * The whole hive as a plain object. Roots are a list rather than an
         * object so that nothing depends on how a JSON implementation orders
         * numeric keys. The classes root is not among them: what it shows is
         * already under the two roots it is a view of.
         *
         * @returns {{ roots: { id: number, key: StoredKey }[] }}
         */
        toJSON(){
            return {
                roots: [...roots.entries()].map(([id, key])=>({ id, key: keyToJSON(key) })),
            };
        },

        /**
         * Replaces the contents with a saved tree. Roots the save does not
         * mention come back empty rather than missing, so a hive is always
         * usable after a restore. A save that kept the classes root as a tree
         * of its own has it folded into the machine's classes, keeping what
         * the machine side already says: the classes a program registered
         * there are still found.
         *
         * @param {any} stored
         */
        fromJSON(stored){
            reset();
            /** @type {RegistryNode[]} */
            const classes = [];
            for (const entry of stored?.roots ?? [])
            {
                const id = entry?.id >>> 0;
                if (id === HKEY_CLASSES_ROOT)
                {
                    classes.push(keyFromJSON(entry.key));
                }
                else if (ROOT_NAMES.has(id))
                {
                    roots.set(id, keyFromJSON(entry.key));
                }
            }
            furnish();
            const machine = /** @type {RegistryNode} */ (
                walk(roots.get(HKEY_LOCAL_MACHINE), segments(MACHINE_CLASSES)));
            for (const tree of classes)
            {
                mergeMissing(machine, tree);
            }
        },

        /**
         * Adds what a saved tree holds and this hive does not, leaving every
         * key and value already here as it is: the registry an installation
         * left, beneath what the programs run since have written over it.
         * `over` lays the tree's values over the ones here instead.
         *
         * @param {any} stored @param {boolean} [over]
         */
        fillFromJSON(stored, over = false){
            for (const entry of stored?.roots ?? [])
            {
                const id = entry?.id >>> 0;
                const tree = keyFromJSON(entry.key);
                if (id === HKEY_CLASSES_ROOT)
                {
                    mergeMissing(/** @type {RegistryNode} */ (
                        walk(roots.get(HKEY_LOCAL_MACHINE), segments(MACHINE_CLASSES))),
                    tree, over);
                }
                else if (ROOT_NAMES.has(id))
                {
                    const root = roots.get(id);
                    if (root)
                    {
                        mergeMissing(root, tree, over);
                    }
                    else
                    {
                        roots.set(id, tree);
                    }
                }
            }
            // An installation's HARDWARE is the machine it was installed on:
            // this one's processors are the ones there are; and what describes
            // the machine (`owned`) is this one's, whatever the installation's
            // registry said of the Windows it ran on.
            furnish(furnishings.filter(entry=>entry.path.startsWith('HARDWARE\\')
                || entry.owned));
        },
    };
    return hive;
}
