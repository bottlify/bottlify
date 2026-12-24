/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Windows' known folders, the one table of them, read by the shell's calls, the registry's Shell
 * Folders, the environment and a new volume's directories. The rows are KnownFolders.h's, with
 * what Wine's shell32:shellpath has of them.
 *
 * Vista moved the profiles, from `Documents and Settings` to `Users`, and gave the folders their
 * GUIDs: `under` is where a folder is from then on, `older` where it was before, for those there
 * were, and `ten` where Windows 10 has it elsewhere.
 */

import { windowsVersion } from '../kernel32/versions.js';

/** @typedef {import('../kernel32/versions.js').WindowsVersion} WindowsVersion */
/** @typedef {'fixed' | 'user' | 'common' | 'virtual'} Category  KF_CATEGORY */
/** The id of the folder one is in, and its path from there. @typedef {[string, string]} Place */
/**
 * `id` is KnownFolders.h's, less its FOLDERID_; `name` the folder's own, which the registry
 * lists it by too, or by its GUID (`published`) where it has no CSIDL. `since` is the major
 * version it came with, Vista's 6 unless said; `parsing` a virtual folder's name in the shell's
 * namespace, which has no path; `made` that a new profile has it before anybody asks.
 *
 * @typedef {{ id: string, guid: string, name: string, csidl?: number[], under?: Place,
 *     older?: Place, ten?: Place, since?: number, parsing?: string, made?: boolean,
 *     published?: boolean }} Row
 */
/** @typedef {Row & { category: Category }} KnownFolder */

const CONTROL_PANEL = '::{21EC2020-3AEA-1069-A2DD-08002B30309D}';
/** @param {string} folder @param {string} name */
const inside = (folder, name)=>`${folder}\\${name}`;
const SYNC_CENTER = inside(CONTROL_PANEL, '::{9C73F5E5-7AE7-4E32-A8E8-8D23B85255BF}');

/** Windows' own places (`fixedPaths`), and four a profile has at one path. @type {Row[]} */
const FIXED = [
    { id: 'Fonts', guid: 'FD228CB7-AE11-4AE3-864C-16F3910AB8FE', name: 'Fonts', csidl: [0x14],
        made: true },
    { id: 'LocalizedResourcesDir', guid: '2A00375E-224C-49DE-B8D1-440DF7EF3DDC',
        name: 'LocalizedResourcesDir', csidl: [0x39] },
    { id: 'Profile', guid: '5E6C858F-0E22-4760-9AFE-EA3317B67173', name: 'Profile', csidl: [0x28],
        made: true },
    { id: 'ProgramData', guid: '62AB5D82-FDC1-4DC3-A9DD-070D1D495D97', name: 'Common AppData',
        csidl: [0x23], made: true },
    { id: 'ProgramFiles', guid: '905E63B6-C1BF-494E-B29C-65B732D3D21A', name: 'ProgramFiles',
        csidl: [0x26], made: true },
    { id: 'ProgramFilesCommon', guid: 'F7F1ED05-9F6D-47A2-AAAE-29D317C6F066',
        name: 'ProgramFilesCommon', csidl: [0x2b], made: true },
    { id: 'ProgramFilesCommonX64', guid: '6365D5A7-0F0D-45E5-87F6-0DA56B6A4F7D',
        name: 'ProgramFilesCommonX64', made: true },
    { id: 'ProgramFilesCommonX86', guid: 'DE974D24-D9C6-4D3E-BF91-F4455120B917',
        name: 'ProgramFilesCommonX86', csidl: [0x2c], made: true },
    { id: 'ProgramFilesX64', guid: '6D809377-6AF0-444B-8957-A3773F02200E', name: 'ProgramFilesX64',
        made: true },
    { id: 'ProgramFilesX86', guid: '7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E', name: 'ProgramFilesX86',
        csidl: [0x2a], made: true },
    { id: 'Public', guid: 'DFDF76A2-C82A-4D63-906A-5644AC457385', name: 'Public', made: true },
    { id: 'ResourceDir', guid: '8AD10C31-2ADB-4296-A8F7-E4701232C972', name: 'ResourceDir',
        csidl: [0x38], made: true },
    { id: 'System', guid: '1AC14E77-02E7-4E5D-B744-2EB1AE5198B7', name: 'System', csidl: [0x25],
        made: true },
    { id: 'SystemX86', guid: 'D65231B0-B2F1-4857-A4CE-A8E7C6EA7D27', name: 'SystemX86',
        csidl: [0x29], made: true },
    { id: 'UserProfiles', guid: '0762D272-C50A-4BB0-A382-697DCD729B80', name: 'UserProfiles',
        csidl: [0x3e], made: true },
    { id: 'Windows', guid: 'F38BF404-1D43-42F2-9305-67DE0B28FC23', name: 'Windows', csidl: [0x24],
        made: true },
    { id: 'CredentialManager', guid: '915221FB-9EFE-4BDA-8FD7-F78DCA774F87',
        name: 'CredentialManager', under: ['RoamingAppData', 'Microsoft\\Credentials'] },
    { id: 'CryptoKeys', guid: 'B88F4DAA-E7BD-49A9-B74D-02885A5DC765', name: 'CryptoKeys',
        under: ['RoamingAppData', 'Microsoft\\Crypto'] },
    { id: 'DpapiKeys', guid: '10C07CD0-EF91-4567-B850-448B77CB37F9', name: 'DpapiKeys',
        under: ['RoamingAppData', 'Microsoft\\Protect'] },
    { id: 'SystemCertificates', guid: '54EED2E0-E7CA-4FDB-9148-0F4247291CFA',
        name: 'SystemCertificates', under: ['RoamingAppData', 'Microsoft\\SystemCertificates'] },
];

/** @type {Row[]} */
const USER = [
    { id: 'AdminTools', guid: '724EF170-A42D-4FEF-9F26-B60E846FBA4F', name: 'Administrative Tools',
        csidl: [0x30], under: ['Programs', 'Administrative Tools'],
        older: ['Programs', 'Administrative Tools'], made: true },
    { id: 'CDBurning', guid: '9E52AB10-F80D-49DF-ACB8-4330F5687855', name: 'CD Burning',
        csidl: [0x3b], under: ['LocalAppData', 'Microsoft\\Windows\\Burn\\Burn'],
        older: ['LocalAppData', 'Microsoft\\CD Burning'] },
    { id: 'Contacts', guid: '56784854-C6CB-462B-8169-88E350ACB882', name: 'Contacts',
        under: ['Profile', 'Contacts'], made: true, published: true },
    { id: 'Cookies', guid: '2B0F765D-C0E9-4171-908E-08A611B84FF6', name: 'Cookies', csidl: [0x21],
        under: ['RoamingAppData', 'Microsoft\\Windows\\Cookies'], older: ['Profile', 'Cookies'],
        ten: ['LocalAppData', 'Microsoft\\Windows\\INetCookies'], made: true },
    { id: 'Desktop', guid: 'B4BFCC3A-DB2C-424C-B029-7FE99A87C641', name: 'Desktop',
        csidl: [0x00, 0x10], under: ['Profile', 'Desktop'], older: ['Profile', 'Desktop'],
        made: true },
    { id: 'Documents', guid: 'FDD39AD0-238F-46AF-ADB4-6C85480369C7', name: 'Personal',
        csidl: [0x05, 0x0c], under: ['Profile', 'Documents'], older: ['Profile', 'My Documents'],
        made: true },
    { id: 'DocumentsLibrary', guid: '7B0DB17D-9CD2-4A93-9733-46CC89022E7C',
        name: 'DocumentsLibrary', under: ['Libraries', 'Documents.library-ms'] },
    { id: 'Downloads', guid: '374DE290-123F-4565-9164-39C4925E467B', name: 'Downloads',
        under: ['Profile', 'Downloads'], made: true, published: true },
    { id: 'Favorites', guid: '1777F761-68AD-4D8A-87BD-30B759FA33DD', name: 'Favorites',
        csidl: [0x06], under: ['Profile', 'Favorites'], older: ['Profile', 'Favorites'],
        made: true },
    { id: 'GameTasks', guid: '054FAE61-4DD8-4787-80B6-090220C4B700', name: 'GameTasks',
        under: ['LocalAppData', 'Microsoft\\Windows\\GameExplorer'] },
    { id: 'History', guid: 'D9DC8A3B-B784-432E-A781-5A1130A75963', name: 'History', csidl: [0x22],
        under: ['LocalAppData', 'Microsoft\\Windows\\History'],
        older: ['Profile', 'Local Settings\\History'], made: true },
    { id: 'ImplicitAppShortcuts', guid: 'BCB5256F-79F6-4CEE-B725-DC34E402FD46',
        name: 'ImplicitAppShortcuts', under: ['UserPinned', 'ImplicitAppShortcuts'], made: true },
    { id: 'InternetCache', guid: '352481E8-33BE-4251-BA85-6007CAEDCF9D', name: 'Cache',
        csidl: [0x20], under: ['LocalAppData', 'Microsoft\\Windows\\Temporary Internet Files'],
        older: ['Profile', 'Local Settings\\Temporary Internet Files'],
        ten: ['LocalAppData', 'Microsoft\\Windows\\INetCache'], made: true },
    { id: 'Libraries', guid: '1B3EA5DC-B587-4786-B4EF-BD1DC332AEAE', name: 'Libraries',
        under: ['RoamingAppData', 'Microsoft\\Windows\\Libraries'], made: true, published: true },
    { id: 'Links', guid: 'BFB9D5E0-C6A9-404C-B2B2-AE6DB6AF4968', name: 'Links',
        under: ['Profile', 'Links'], made: true, published: true },
    { id: 'LocalAppData', guid: 'F1B32785-6FBA-4FCF-9D55-7B8E7F157091', name: 'Local AppData',
        csidl: [0x1c], under: ['Profile', 'AppData\\Local'],
        older: ['Profile', 'Local Settings\\Application Data'], made: true },
    { id: 'LocalAppDataLow', guid: 'A520A1A4-1780-4FF6-BD18-167343C5AF16', name: 'LocalAppDataLow',
        under: ['Profile', 'AppData\\LocalLow'], made: true, published: true },
    { id: 'Music', guid: '4BD8D571-6D19-48D3-BE97-422220080E43', name: 'My Music', csidl: [0x0d],
        under: ['Profile', 'Music'], older: ['Documents', 'My Music'], made: true },
    { id: 'MusicLibrary', guid: '2112AB0A-C86A-4FFE-A368-0DE96E47012E', name: 'MusicLibrary',
        under: ['Libraries', 'Music.library-ms'] },
    { id: 'NetHood', guid: 'C5ABBF53-E17F-4121-8900-86626FC2C973', name: 'NetHood', csidl: [0x13],
        under: ['RoamingAppData', 'Microsoft\\Windows\\Network Shortcuts'],
        older: ['Profile', 'NetHood'], made: true },
    { id: 'OriginalImages', guid: '2C36C0AA-5812-4B87-BFD0-4CD0DFB19B39', name: 'Original Images',
        under: ['LocalAppData', 'Microsoft\\Windows Photo Gallery\\Original Images'] },
    { id: 'PhotoAlbums', guid: '69D2CF90-FC33-4FB7-9A0C-EBB0F0FCB43C', name: 'PhotoAlbums',
        under: ['Pictures', 'Slide Shows'] },
    { id: 'Pictures', guid: '33E28130-4E1E-4676-835A-98395C3BC3BB', name: 'My Pictures',
        csidl: [0x27], under: ['Profile', 'Pictures'], older: ['Documents', 'My Pictures'],
        made: true },
    { id: 'PicturesLibrary', guid: 'A990AE9F-A03B-4E80-94BC-9912D7504104', name: 'PicturesLibrary',
        under: ['Libraries', 'Pictures.library-ms'] },
    { id: 'Playlists', guid: 'DE92C1C7-837F-4F69-A3BB-86E631204A23', name: 'Playlists',
        under: ['Music', 'Playlists'] },
    { id: 'PrintHood', guid: '9274BD8D-CFD1-41C3-B35E-B13F55A758F4', name: 'PrintHood',
        csidl: [0x1b], under: ['RoamingAppData', 'Microsoft\\Windows\\Printer Shortcuts'],
        older: ['Profile', 'PrintHood'], made: true },
    { id: 'Programs', guid: 'A77F5D77-2E2B-44C3-A6A2-ABA601054A51', name: 'Programs', csidl: [0x02],
        under: ['StartMenu', 'Programs'], older: ['StartMenu', 'Programs'], made: true },
    { id: 'QuickLaunch', guid: '52A4F021-7B75-48A9-9F6B-4B87A210BC8F', name: 'Quick Launch',
        under: ['RoamingAppData', 'Microsoft\\Internet Explorer\\Quick Launch'] },
    { id: 'Recent', guid: 'AE50C081-EBD2-438A-8655-8A092E34987A', name: 'Recent', csidl: [0x08],
        under: ['RoamingAppData', 'Microsoft\\Windows\\Recent'], older: ['Profile', 'Recent'],
        made: true },
    { id: 'Ringtones', guid: 'C870044B-F49E-4126-A9C3-B52A1FF411E8', name: 'Ringtones',
        under: ['LocalAppData', 'Microsoft\\Windows\\Ringtones'], made: true },
    { id: 'RoamingAppData', guid: '3EB685DB-65F9-4CF6-A03A-E3EF65729F3D', name: 'AppData',
        csidl: [0x1a], under: ['Profile', 'AppData\\Roaming'],
        older: ['Profile', 'Application Data'], made: true },
    { id: 'SavedGames', guid: '4C5C32FF-BB9D-43B0-B5B4-2D72E54EAAA4', name: 'SavedGames',
        under: ['Profile', 'Saved Games'], made: true, published: true },
    { id: 'SavedSearches', guid: '7D1D3A04-DEBB-4115-95CF-2F29DA2920DA', name: 'Searches',
        under: ['Profile', 'Searches'], made: true, published: true },
    { id: 'SendTo', guid: '8983036C-27C0-404B-8F08-102D10DCFD74', name: 'SendTo', csidl: [0x09],
        under: ['RoamingAppData', 'Microsoft\\Windows\\SendTo'], older: ['Profile', 'SendTo'],
        made: true },
    { id: 'SidebarParts', guid: 'A75D362E-50FC-4FB7-AC2C-A8BEAA314493', name: 'Gadgets',
        under: ['LocalAppData', 'Microsoft\\Windows Sidebar\\Gadgets'] },
    { id: 'StartMenu', guid: '625B53C3-AB48-4EC1-BA1F-A1EF4146FC19', name: 'Start Menu',
        csidl: [0x0b], under: ['RoamingAppData', 'Microsoft\\Windows\\Start Menu'],
        older: ['Profile', 'Start Menu'], made: true },
    { id: 'Startup', guid: 'B97D20BB-F46A-4C97-BA10-5E3608430854', name: 'Startup', csidl: [0x07],
        under: ['Programs', 'Startup'], older: ['Programs', 'Startup'], made: true },
    { id: 'Templates', guid: 'A63293E8-664E-48DB-A079-DF759E0509F7', name: 'Templates',
        csidl: [0x15], under: ['RoamingAppData', 'Microsoft\\Windows\\Templates'],
        older: ['Profile', 'Templates'], made: true },
    { id: 'UserPinned', guid: '9E3995AB-1F9C-4F13-B827-48B24B6C7174', name: 'User Pinned',
        under: ['QuickLaunch', 'User Pinned'], made: true },
    { id: 'UserProgramFiles', guid: '5CD7AEE2-2219-4A67-B85D-6C9CE15660CB',
        name: 'UserProgramFiles', under: ['LocalAppData', 'Programs'] },
    { id: 'UserProgramFilesCommon', guid: 'BCBD3057-CA5C-4622-B42D-BC56DB0AE516',
        name: 'UserProgramFilesCommon', under: ['UserProgramFiles', 'Common'] },
    { id: 'Videos', guid: '18989B1D-99B5-455B-841C-AB7C74E4DDFC', name: 'My Video', csidl: [0x0e],
        under: ['Profile', 'Videos'], older: ['Documents', 'My Videos'], made: true },
    { id: 'VideosLibrary', guid: '491E922F-5643-4AF4-A7EB-4E7A138D8174', name: 'VideosLibrary',
        under: ['Libraries', 'Videos.library-ms'] },
    { id: 'AccountPictures', guid: '008CA0B1-55B4-4C56-B8A8-4DE4B299D3BE', name: 'AccountPictures',
        under: ['RoamingAppData', 'Microsoft\\Windows\\AccountPictures'], since: 10, made: true },
    { id: 'Screenshots', guid: 'B7BEDE81-DF94-4682-A7D8-57A52620B86F', name: 'Screenshots',
        under: ['Pictures', 'Screenshots'], since: 10, made: true },
    { id: 'AppDataDocuments', guid: '7BE16610-1F7F-44AC-BFF0-83E15F2FFCA1',
        name: 'AppDataDocuments', under: ['LocalAppData', 'Documents'], since: 10, made: true },
];

/** Every user's, in the public profile or, before Vista, All Users. @type {Row[]} */
const COMMON = [
    { id: 'CommonAdminTools', guid: 'D0384E7D-BAC3-4797-8F14-CBA229B392B5',
        name: 'Common Administrative Tools', csidl: [0x2f],
        under: ['CommonPrograms', 'Administrative Tools'],
        older: ['CommonPrograms', 'Administrative Tools'], made: true },
    { id: 'CommonOEMLinks', guid: 'C1BAE2D0-10DF-4334-BEDD-7AA20B227A9D', name: 'OEM Links',
        csidl: [0x3a], under: ['ProgramData', 'OEM Links'], older: ['AllUsers', 'OEM Links'] },
    { id: 'CommonPrograms', guid: '0139D44E-6AFE-49F2-8690-3DAFCAE6FFB8', name: 'Common Programs',
        csidl: [0x17], under: ['CommonStartMenu', 'Programs'],
        older: ['CommonStartMenu', 'Programs'], made: true },
    { id: 'CommonStartMenu', guid: 'A4115719-D62E-491D-AA7C-E74B8BE3B067',
        name: 'Common Start Menu', csidl: [0x16],
        under: ['ProgramData', 'Microsoft\\Windows\\Start Menu'], older: ['AllUsers', 'Start Menu'],
        made: true },
    { id: 'CommonStartup', guid: '82A5EA35-D9CD-47C5-9629-E15D2F714E6E', name: 'Common Startup',
        csidl: [0x18], under: ['CommonPrograms', 'Startup'], older: ['CommonPrograms', 'Startup'],
        made: true },
    { id: 'CommonTemplates', guid: 'B94237E7-57AC-4347-9151-B08C6C32D1F7', name: 'Common Templates',
        csidl: [0x2d], under: ['ProgramData', 'Microsoft\\Windows\\Templates'],
        older: ['AllUsers', 'Templates'], made: true },
    { id: 'DeviceMetadataStore', guid: '5CE4A5E9-E4EB-479D-B89F-130C02886155',
        name: 'Device Metadata Store',
        under: ['ProgramData', 'Microsoft\\Windows\\DeviceMetadataStore'] },
    { id: 'PublicDesktop', guid: 'C4AA340D-F20F-4863-AFEF-F87EF2E6BA25', name: 'Common Desktop',
        csidl: [0x19], under: ['Public', 'Desktop'], older: ['AllUsers', 'Desktop'], made: true },
    { id: 'PublicDocuments', guid: 'ED4824AF-DCE4-45A8-81E2-FC7965083634', name: 'Common Documents',
        csidl: [0x2e], under: ['Public', 'Documents'], older: ['AllUsers', 'Documents'],
        made: true },
    { id: 'PublicDownloads', guid: '3D644C9B-1FB8-4F30-9B45-F670235F79C0', name: 'CommonDownloads',
        under: ['Public', 'Downloads'], made: true },
    { id: 'PublicGameTasks', guid: 'DEBF2536-E1A8-4C59-B6A2-414586476AEA', name: 'PublicGameTasks',
        under: ['ProgramData', 'Microsoft\\Windows\\GameExplorer'] },
    { id: 'PublicLibraries', guid: '48DAF80B-E6CF-4F4E-B800-0E69D84EE384', name: 'PublicLibraries',
        under: ['Public', 'Libraries'], made: true },
    { id: 'PublicMusic', guid: '3214FAB5-9757-4298-BB61-92A9DEAA44FF', name: 'CommonMusic',
        csidl: [0x35], under: ['Public', 'Music'], older: ['PublicDocuments', 'My Music'],
        made: true },
    { id: 'PublicPictures', guid: 'B6EBFB86-6907-413C-9AF7-4FC2ABF07CC5', name: 'CommonPictures',
        csidl: [0x36], under: ['Public', 'Pictures'], older: ['PublicDocuments', 'My Pictures'],
        made: true },
    { id: 'PublicRingtones', guid: 'E555AB60-153B-4D17-9F04-A5FE99FC15EC', name: 'CommonRingtones',
        under: ['ProgramData', 'Microsoft\\Windows\\Ringtones'], made: true },
    { id: 'PublicVideos', guid: '2400183A-6185-49FB-A2D8-4A392A602BA3', name: 'CommonVideo',
        csidl: [0x37], under: ['Public', 'Videos'], older: ['PublicDocuments', 'My Videos'],
        made: true },
    { id: 'RecordedTVLibrary', guid: '1A6FDBA2-F42D-4358-A798-B74D745926C5',
        name: 'RecordedTVLibrary', under: ['PublicLibraries', 'RecordedTV.library-ms'] },
    { id: 'SampleMusic', guid: 'B250C668-F57D-4EE1-A63C-290EE7D1AA1F', name: 'SampleMusic',
        under: ['PublicMusic', 'Sample Music'] },
    { id: 'SamplePictures', guid: 'C4900540-2379-4C75-844B-64E6FAF8716B', name: 'SamplePictures',
        under: ['PublicPictures', 'Sample Pictures'] },
    { id: 'SamplePlaylists', guid: '15CA69B3-30EE-49C1-ACE1-6B5EC372AFB5', name: 'SamplePlaylists',
        under: ['PublicMusic', 'Sample Playlists'] },
    { id: 'SampleVideos', guid: '859EAD94-2E85-48AD-A71A-0969CB56A6CD', name: 'SampleVideos',
        under: ['PublicVideos', 'Sample Videos'] },
    { id: 'SidebarDefaultParts', guid: '7B396E54-9EC5-4300-BE0A-2482EBAE1A26',
        name: 'Default Gadgets', under: ['ProgramFiles', 'Windows Sidebar\\Gadgets'] },
];

/** Folders of the shell's namespace alone. @type {Row[]} */
const VIRTUAL = [
    { id: 'AddNewPrograms', guid: 'DE61D971-5EBC-4F02-A3A9-6C82895E5C04',
        name: 'AddNewProgramsFolder',
        parsing: inside(CONTROL_PANEL, '::{15eae92e-f17a-4431-9f28-805e482dafd4}') },
    { id: 'AppUpdates', guid: 'A305CE99-F527-492B-8B1A-7E76FA98D6E4', name: 'AppUpdatesFolder',
        parsing: inside(inside(CONTROL_PANEL, '::{7b81be6a-ce2b-4676-a29e-eb907a5126c5}'),
            '::{d450a8a1-9568-45c7-9c0e-b4f9fb4537bd}') },
    { id: 'ChangeRemovePrograms', guid: 'DF7266AC-9274-4867-8D55-3BD661DE872D',
        name: 'ChangeRemoveProgramsFolder',
        parsing: inside(CONTROL_PANEL, '::{7b81be6a-ce2b-4676-a29e-eb907a5126c5}') },
    { id: 'ComputerFolder', guid: '0AC0837C-BBF8-452A-850D-79D08E667CA7', name: 'MyComputerFolder',
        csidl: [0x11], parsing: '::{20D04FE0-3AEA-1069-A2D8-08002B30309D}' },
    { id: 'ConflictFolder', guid: '4BFEFB45-347D-4006-A5BE-AC0CB0567192', name: 'ConflictFolder',
        parsing: inside(SYNC_CENTER, '::{E413D040-6788-4C22-957E-175D1C513A34},') },
    { id: 'ConnectionsFolder', guid: '6F0CD92B-2E97-45D1-88FF-B0D186B8DEDD',
        name: 'ConnectionsFolder', csidl: [0x31],
        parsing: inside(CONTROL_PANEL, '::{7007ACC7-3202-11D1-AAD2-00805FC1270E}') },
    { id: 'ControlPanelFolder', guid: '82A74AEB-AEB4-465C-A014-D097EE346D63',
        name: 'ControlPanelFolder', csidl: [0x03],
        parsing: CONTROL_PANEL },
    { id: 'Games', guid: 'CAC52C1A-B53D-4EDC-92D7-6B2E8AC19434', name: 'Games',
        parsing: '::{ED228FDF-9EA8-4870-83b1-96b02CFE0D52}' },
    { id: 'HomeGroup', guid: '52528A6B-B9E3-4ADD-B60D-588C2DBA842D', name: 'HomeGroupFolder',
        parsing: '::{B4FB3F98-C1EA-428d-A78A-D1F5659CBA93}' },
    { id: 'InternetFolder', guid: '4D9F7874-4E0C-4904-967B-40B0D20C3E4B', name: 'InternetFolder',
        csidl: [0x01], parsing: '::{871C5380-42A0-1069-A2EA-08002B30309D}' },
    { id: 'NetworkFolder', guid: 'D20BEEC4-5CA8-4905-AE3B-BF251EA09B53',
        name: 'NetworkPlacesFolder', csidl: [0x12],
        parsing: '::{F02C1A0D-BE21-4350-88B0-7367FC96EF3C}' },
    { id: 'PrintersFolder', guid: '76FC4E2D-D6AD-4519-A663-37BD56068185', name: 'PrintersFolder',
        csidl: [0x04],
        parsing: inside(CONTROL_PANEL, '::{2227A280-3AEA-1069-A2DE-08002B30309D}') },
    { id: 'RecycleBinFolder', guid: 'B7534046-3ECB-4C18-BE4E-64CD4CB7D6AC',
        name: 'RecycleBinFolder', csidl: [0x0a],
        parsing: '::{645FF040-5081-101B-9F08-00AA002F954E}' },
    { id: 'SEARCH_CSC', guid: 'EE32E446-31CA-4ABA-814F-A5EBD2FD6D5E', name: 'CSCFolder',
        parsing: 'shell:::{BD7A2E7B-21CB-41b2-A086-B309680C6B7E}\\*' },
    { id: 'SearchHome', guid: '190337D1-B8CA-4121-A639-6D472D16972A', name: 'SearchHomeFolder',
        parsing: '::{9343812e-1c37-4a49-a12e-4b2d810d956b}' },
    { id: 'SEARCH_MAPI', guid: '98EC0E18-2098-4D44-8644-66979315A281', name: 'MAPIFolder',
        parsing: 'shell:::{89D83576-6BD1-4C86-9454-BEB04E94C819}\\*' },
    { id: 'SyncManagerFolder', guid: '43668BF8-C14E-49B2-97C9-747784D784B7',
        name: 'SyncCenterFolder',
        parsing: SYNC_CENTER },
    { id: 'SyncResultsFolder', guid: '289A9A43-BE44-4057-A41B-587A76D7E7F9',
        name: 'SyncResultsFolder',
        parsing: inside(SYNC_CENTER, '::{BC48B32F-5910-47F5-8570-5074A8A5636A},') },
    { id: 'SyncSetupFolder', guid: '0F214138-B1D3-4A90-BBA9-27CBC0C5389A', name: 'SyncSetupFolder',
        parsing: inside(SYNC_CENTER, '::{F1390A9A-A3F4-4E5D-9C5F-98F3BD8D935C},') },
    { id: 'UsersFiles', guid: 'F3CE0F7C-4901-4ACC-8648-D5D44B04EF8F', name: 'UsersFilesFolder',
        parsing: '::{59031a47-3f72-44a7-89c5-5595fe6b30ee}' },
    { id: 'UsersLibraries', guid: 'A302545D-DEFF-464B-ABE8-61C8648D939B',
        name: 'UsersLibrariesFolder', parsing: '::{031E4825-7B94-4dc3-B131-E946B44C8DD5}' },
];

/** @type {readonly KnownFolder[]} */
export const KNOWN_FOLDERS = Object.freeze(Object.entries({ fixed: FIXED, user: USER,
    common: COMMON, virtual: VIRTUAL }).flatMap(([category, rows])=>rows.map(row=>
    Object.freeze({ ...row, category: /** @type {Category} */ (category) }))));

const BY_ID = new Map(KNOWN_FOLDERS.map(row=>[row.id, row]));
const BY_GUID = new Map(KNOWN_FOLDERS.map(row=>[`{${row.guid}}`, row]));
const BY_CSIDL = new Map(KNOWN_FOLDERS.flatMap(row=>(row.csidl ?? []).map(csidl=>
    /** @type {[number, KnownFolder]} */ ([csidl, row]))));

/** @param {string} guid  in braces, its letters large */
export const folderByGuid = guid=>BY_GUID.get(guid);
/** @param {number} csidl  with no flags */
export const folderByCsidl = csidl=>BY_CSIDL.get(csidl);

/** Where a folder is, or was, from the one it is in. @param {Row} row @param {number} major */
const placeOf = (row, major)=>(major < 6 ? row.older
    : major < (row.since ?? 6) ? undefined : major >= 10 && row.ten ? row.ten : row.under);

/**
 * The places every other folder is under, by their ids.
 *
 * A 64-bit Windows keeps its 32-bit programs in `Program Files (x86)`: a 32-bit process's
 * program folder is that one, a 64-bit one's `Program Files`, and either names both. On a
 * 32-bit Windows they are all the one folder.
 *
 * @param {WindowsVersion} windows @param {{ machine64?: boolean, long?: boolean }} process
 * @returns {Record<string, string>}
 */
function fixedPaths({ profiles, major }, { machine64 = false, long = false }){
    const { user, allUsers, public: shared } = profiles;
    const native = 'C:\\Program Files';
    const narrow = machine64 ? 'C:\\Program Files (x86)' : native;
    const own = long ? native : narrow;
    return {
        Windows: 'C:\\WINDOWS',
        Fonts: 'C:\\WINDOWS\\Fonts',
        ResourceDir: 'C:\\WINDOWS\\resources',
        LocalizedResourcesDir: 'C:\\WINDOWS\\resources\\0409',
        System: 'C:\\WINDOWS\\system32',
        SystemX86: machine64 ? 'C:\\WINDOWS\\SysWOW64' : 'C:\\WINDOWS\\system32',
        ProgramFiles: own,
        ProgramFilesCommon: `${own}\\Common Files`,
        ProgramFilesX86: narrow,
        ProgramFilesCommonX86: `${narrow}\\Common Files`,
        ProgramFilesX64: native,
        ProgramFilesCommonX64: `${native}\\Common Files`,
        UserProfiles: user.slice(0, user.lastIndexOf('\\')),
        Profile: user,
        // Not a known folder: what every user shares, before Vista parted it in two.
        AllUsers: allUsers,
        ProgramData: major < 6 ? `${allUsers}\\Application Data` : allUsers,
        ...shared === null ? {} : { Public: shared },
    };
}

/**
 * The folders of a Windows that have a path, by their names. One table, because a program reads
 * the same folder two ways - the registry's value and the shell's own call - and compares.
 *
 * @param {WindowsVersion} [windows]
 * @param {{ machine64?: boolean, long?: boolean }} [process]  a 64-bit Windows, and a
 *     64-bit process on it
 * @returns {Readonly<Record<string, string>>}
 */
export function shellFolders(windows = windowsVersion(), process = {}){
    const fixed = fixedPaths(windows, process);
    /** @param {string} id @returns {string | undefined} */
    const pathOf = id=>{
        const row = BY_ID.get(id);
        const place = row && placeOf(row, windows.major);
        const parent = place && pathOf(place[0]);
        return fixed[id] ?? (parent && `${parent}\\${place[1]}`);
    };
    return Object.freeze(Object.fromEntries(KNOWN_FOLDERS.flatMap(({ id, name })=>{
        const path = pathOf(id);
        return path === undefined ? [] : [[name, path]];
    })));
}

/**
 * The directories a new volume of a Windows has for its folders, each parent before its
 * children. A setup copies into a folder it was told of without making it first, and one
 * promised and absent fails that copy.
 *
 * @param {WindowsVersion} [windows] @param {boolean} [machine64]
 * @returns {string[]}
 */
export function shellFolderDirectories(windows = windowsVersion(), machine64 = false){
    const paths = shellFolders(windows, { machine64 });
    /** @type {Set<string>} */
    const directories = new Set();
    for (const { name, made } of KNOWN_FOLDERS)
    {
        const parts = made && paths[name] ? paths[name].split('\\') : [];
        for (let depth = 2; depth <= parts.length; depth++)
        {
            directories.add(parts.slice(0, depth).join('\\'));
        }
    }
    return [...directories];
}

/** What the registry's Shell Folders calls a folder. @param {KnownFolder} row */
const valueName = row=>(row.csidl ? row.name : `{${row.guid}}`);

/**
 * The values of the registry's Shell Folders keys: the user's or everybody's. `owned` names
 * those any Windows has, so that a hive kept from another one loses what this one lacks.
 *
 * @param {'user' | 'common'} whose @param {Readonly<Record<string, string>>} folders
 * @returns {{ values: Record<string, string>, owned: string[] }}
 */
export function folderValues(whose, folders){
    const beside = whose === 'user' ? 'Fonts' : 'ProgramData';
    const rows = KNOWN_FOLDERS.filter(row=>row.id === beside
        || (row.category === whose && (row.csidl || row.published)));
    return { owned: rows.map(valueName), values: Object.fromEntries(rows
        .filter(row=>folders[row.name] !== undefined)
        .map(row=>[valueName(row), folders[row.name]])) };
}
