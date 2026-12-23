/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * machine - what a run of this engine tells Windows Installer the machine is, the same to a
 * package a program installs and to one a Steam bottle's install applies (`steam/redist.js`).
 */

import { shellFolders } from '../advapi32/registry.js';
import { USER_NAME, USER_SID_TEXT } from '../advapi32/tokens.js';
import { COMPUTER_NAME } from '../kernel32/drives.js';
import { installerVersion } from './version.js';

/**
 * The machine the installer describes in its properties; `tempFolder` ends in a backslash.
 *
 * @typedef {{ windows: import('../kernel32/versions.js').WindowsVersion, computerName: string,
 *     userName: string, userSid: string, language: number, screenWidth: number,
 *     screenHeight: number, colorBits: number, memoryMegabytes: number, tempFolder: string,
 *     environment: (name: string) => string | null, now: () => Date,
 *     amd64?: boolean }} Machine
 */

/**
 * The machine a run of this engine is, as the installer describes it: its
 * names, its user, its screen where the run says no other.
 *
 * @param {import('../kernel32/versions.js').WindowsVersion} windows
 * @param {boolean} amd64
 * @returns {Machine}
 */
export const engineMachine = (windows, amd64)=>({
    windows, amd64, computerName: COMPUTER_NAME, userName: USER_NAME, userSid: USER_SID_TEXT,
    language: 0x0409, screenWidth: 1024, screenHeight: 768, colorBits: 32,
    memoryMegabytes: 1024, tempFolder: 'C:\\WINDOWS\\TEMP\\',
    environment: ()=>null, now: ()=>new Date(),
});

/** A folder's path as the installer writes one. @param {string} path */
export const slashed = path=>(path.endsWith('\\') ? path : `${path}\\`);

/**
 * The properties the installer sets about the machine before the package's.
 *
 * @param {Machine} machine
 * @returns {Map<string, string>}
 */
export function machineProperties(machine){
    const { windows } = machine;
    // The 32-bit components' folders, ProgramFilesFolder Program Files (x86) on a
    // 64-bit Windows; the 64-bit ones' are the ...64Folder properties.
    const folders = shellFolders(windows, { machine64: machine.amd64 === true });
    const version = installerVersion(windows);
    const now = machine.now();
    /** @param {number} value */
    const two = value=>String(value).padStart(2, '0');
    const windowsFolder = slashed(folders.Windows);
    // A 64-bit Windows names both widths' folders, as the installer service does:
    // a component goes where its width's are, SystemFolder the 32-bit one there.
    const amd64 = machine.amd64 === true;
    /** @type {[string, string | number][]} */
    const entries = [
        ['VersionNT', windows.major * 100 + windows.minor],
        ['WindowsBuild', windows.build],
        ['ServicePackLevel', windows.servicePackMajor],
        ['ServicePackLevelMinor', windows.servicePackMinor],
        ['MsiNTProductType', windows.productType],
        ['Intel', 6],
        ['Msix64', amd64 ? 6 : ''],
        ['VersionNT64', amd64 ? windows.major * 100 + windows.minor : ''],
        ['VersionMsi', `${version[0]}.${two(version[1])}`],
        ['WindowsFolder', windowsFolder],
        ['WindowsVolume', windowsFolder.slice(0, 3)],
        ['SystemFolder', amd64 ? `${windowsFolder}SysWOW64\\` : slashed(folders.System)],
        ['System64Folder', amd64 ? slashed(folders.System) : ''],
        ['System16Folder', `${windowsFolder}system\\`],
        ['TempFolder', slashed(machine.tempFolder)],
        ['ProgramFilesFolder', slashed(folders.ProgramFiles)],
        ['CommonFilesFolder', slashed(folders.CommonFiles)],
        ['ProgramFiles64Folder', amd64 ? slashed(folders.ProgramFiles64) : ''],
        ['CommonFiles64Folder', amd64 ? slashed(folders.CommonFiles64) : ''],
        ['FontsFolder', slashed(folders.Fonts)],
        ['AppDataFolder', slashed(folders.AppData)],
        ['LocalAppDataFolder', slashed(folders['Local AppData'])],
        ['CommonAppDataFolder', slashed(folders['Common AppData'])],
        ['PersonalFolder', slashed(folders.Personal)],
        ['DesktopFolder', slashed(folders['Common Desktop'])],
        ['ProgramMenuFolder', slashed(folders['Common Programs'])],
        ['StartMenuFolder', slashed(folders['Common Start Menu'])],
        ['StartupFolder', slashed(folders['Common Startup'])],
        ['SendToFolder', `${slashed(folders.Profile)}SendTo\\`],
        ['FavoritesFolder', `${slashed(folders.Profile)}Favorites\\`],
        ['TemplateFolder', `${slashed(folders.Profile)}Templates\\`],
        ['NetHoodFolder', `${slashed(folders.Profile)}NetHood\\`],
        ['PrintHoodFolder', `${slashed(folders.Profile)}PrintHood\\`],
        ['RecentFolder', `${slashed(folders.Profile)}Recent\\`],
        ['MyPicturesFolder', `${slashed(folders.Personal)}My Pictures\\`],
        ['AdminToolsFolder', `${slashed(folders['Common Programs'])}Administrative Tools\\`],
        ['ROOTDRIVE', windowsFolder.slice(0, 3)],
        ['Privileged', 1],
        ['AdminUser', 1],
        ['LogonUser', machine.userName],
        ['UserSID', machine.userSid],
        ['ComputerName', machine.computerName],
        ['UserLanguageID', machine.language],
        ['SystemLanguageID', machine.language],
        ['ScreenX', machine.screenWidth],
        ['ScreenY', machine.screenHeight],
        ['ColorBits', machine.colorBits],
        ['PhysicalMemory', machine.memoryMegabytes],
        ['VirtualMemory', machine.memoryMegabytes * 2],
        ['TTCSupport', 1],
        ['ShellAdvtSupport', 1],
        ['OLEAdvtSupport', 1],
        ['Time', `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`],
        ['Date', `${two(now.getMonth() + 1)}/${two(now.getDate())}/${now.getFullYear()}`],
        ['ALLUSERS', ''],
        ['INSTALLLEVEL', 1],
    ];
    return new Map(entries.filter(([, value])=>value !== '')
        .map(([name, value])=>[name, String(value)]));
}
