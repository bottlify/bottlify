/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * redist.js over a directory: which shared depots an install takes, what a Steam
 * install script asks for, and a redistributable's packages applied to a bottle
 * -- a real installer database and cabinets, built here, inside a program, as a
 * bootstrapper carries them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrapper, cabinet, gameSetup, runtimeWithDirectX } from './redist.fixture.js';
import * as redist from './redist.js';
import {
    applyPackage, compareVersions, imageMachine, parseInstallScript, registryValue,
    unpackRedistributable, writeRegistry,
} from './redist.js';
import { directoryTree } from './install-directory.js';
import { managedExe } from '../../../../tools/fixtures/managed-exe.mjs';

/** redist.js's install over a directory on this disk, as a host install runs it. */
const installRedistributables = (/** @type {string} */ directory,
    /** @type {string[]} */ scripts, /** @type {'x86' | 'amd64'} */ machine)=>
    redist.installRedistributables(directoryTree(directory), scripts, machine);
/** And Steam's own step over one. @param {string} directory @param {any} what */
const installSteamRedistributables = (directory, what)=>
    redist.installSteamRedistributables(directoryTree(directory), what);

const HKLM = 0x80000002;
const HKCU = 0x80000001;

/** @param {string} text */
const latin1 = text=>Uint8Array.from(text, c=>c.charCodeAt(0));

test('an install script: its registry values and the programs it runs', ()=>{
    const script = parseInstallScript(String.raw`"Installscript"
{
    "Registry"
    {
        "HKEY_LOCAL_MACHINE\\SOFTWARE\\Vendor\\Game"
        {
            "string" { "InstDir" "%INSTALLDIR%" }
            "dword" { "Installed" "1" }
        }
        "HKEY_CURRENT_USER\\Software\\Vendor" { "string" { "Language" "1033" } }
    }
    "Run Process"
    {
        "VCRedist"
        {
            "process 1" "%INSTALLDIR%\\redist\\vc_redist.x86.exe"
            "Command 1" "/q"
            "Process 2" "%INSTALLDIR%\\redist\\vc_redist.x64.exe"
            "Requirement_OS" { "Is64BitWindows" "1" }
        }
    }
}
"kvsignatures" { "Installscript" "00" }`);
    assert.deepEqual(script.registry.map(({ root, key, name, type })=>({ root, key, name, type })),
        [
            { root: HKLM, key: 'SOFTWARE\\Vendor\\Game', name: 'InstDir', type: 1 },
            { root: HKLM, key: 'SOFTWARE\\Vendor\\Game', name: 'Installed', type: 4 },
            { root: HKCU, key: 'Software\\Vendor', name: 'Language', type: 1 },
        ]);
    assert.deepEqual(script.registry[0].data, latin1('C:\\App\0'), '%INSTALLDIR% is the bottle\'s');
    assert.deepEqual([...script.registry[1].data], [1, 0, 0, 0]);
    assert.deepEqual(script.runs, [{ name: 'VCRedist', requires64: true, programs: [
        { path: 'C:\\App\\redist\\vc_redist.x86.exe', arguments: '/q' },
        { path: 'C:\\App\\redist\\vc_redist.x64.exe', arguments: '' },
    ] }]);
});

test('an install script running Windows Installer runs the package msiexec is given', ()=>{
    // XNA Framework 4.0's step in a game's script: msiexec is Windows' own and
    // never in the app; the program the step installs is the package.
    const script = parseInstallScript(String.raw`"installscript"
{
    "run process"
    {
        "installed"
        {
            "process 1" "%windir%\\system32\\msiexec.exe"
            "command 1" "/package \"%INSTALLDIR%\\xnafx40_redist.msi\" /passive"
        }
        "other"
        {
            "process 1" "msiexec"
            "command 1" "/qn /i %INSTALLDIR%\\redist\\runtime.msi"
        }
    }
}`);
    assert.deepEqual(script.runs.map(run=>run.programs.map(program=>program.path)),
        [['C:\\App\\xnafx40_redist.msi'], ['C:\\App\\redist\\runtime.msi']]);
});

test('a Registry table\'s values are typed by their prefixes; versions compare by field', ()=>{
    assert.deepEqual(registryValue('#14'), { type: 4, data: Uint8Array.of(14, 0, 0, 0) });
    assert.deepEqual(registryValue('#x0aff'), { type: 3, data: Uint8Array.of(10, 255) });
    assert.equal(registryValue('#%%SystemRoot%').type, 2);
    assert.deepEqual(registryValue('##1'), { type: 1, data: latin1('#1\0') });
    assert.deepEqual(registryValue('a[~]b'), { type: 7, data: latin1('a\0b\0\0') });
    assert.equal(registryValue('v14.0').type, 1);
    assert.ok(compareVersions('14.24.28127.4', '14.0.24215.1') > 0);
    assert.equal(compareVersions('9.0', '9.0.0'), 0);
});

test('registry writes go into a hive\'s JSON, a later value of a name over an earlier', ()=>{
    const hive = writeRegistry(null, [
        { root: HKLM, key: 'SOFTWARE\\A\\B', name: 'X', type: 4, data: Uint8Array.of(1, 0, 0, 0) },
        { root: HKLM, key: 'software\\a\\b', name: 'x', type: 4, data: Uint8Array.of(2, 0, 0, 0) },
    ]);
    const leaf = { name: 'B', keys: [], values: [{ name: 'x', type: 4, data: [2, 0, 0, 0] }] };
    assert.deepEqual(hive, { roots: [{ id: HKLM, key: { name: '', values: [], keys: [
        { name: 'SOFTWARE', values: [], keys: [{ name: 'A', values: [], keys: [leaf] }] }] } }] });
});

test('a PE image says its machine', ()=>{
    const image = new Uint8Array(0x100);
    const view = new DataView(image.buffer);
    view.setUint32(0x3c, 0x80, true);
    view.setUint16(0x84, 0x8664, true);
    assert.equal(imageMachine(image), 'amd64');
    view.setUint16(0x84, 0x14c, true);
    assert.equal(imageMachine(image), 'x86');
});

test('a bootstrapper\'s package is applied by its tables on the machine it is for', async()=>{
    const program = await bootstrapper({ wide: true, version: '14.0.1', size: 40, fill: 0x64 });
    const { packages, files } = await unpackRedistributable(program);
    assert.equal(packages.length, 1, 'the package inside the container inside the program');

    const wide = applyPackage(packages[0], files, 'amd64');
    assert.deepEqual(wide.files.map(file=>[file.path, file.bytes.length, file.bytes[0]]),
        [['C:\\WINDOWS\\system32\\vcruntime140.dll', 40, 0x64]],
        'its folder set by the custom action; the false condition\'s file left out');
    assert.deepEqual(wide.registry.map(({ key, name, data })=>[key, name, [...data]]), [
        ['SOFTWARE\\VC\\Runtimes\\x64', 'Installed', [1, 0, 0, 0]],
        ['SOFTWARE\\VC\\Runtimes\\x64', 'Version', [...latin1('14.0.1\0')]],
    ], 'the detection component\'s rows, the property read');
    assert.deepEqual(wide.skipped, ['tool.exe: its directory is not a Windows folder']);

    assert.deepEqual(applyPackage(packages[0], files, 'x86').files, [],
        'a 64-bit component is no 32-bit machine\'s');
    const narrow = await unpackRedistributable(
        await bootstrapper({ wide: false, version: '14.0.1', size: 30 }));
    assert.deepEqual(applyPackage(narrow.packages[0], narrow.files, 'amd64').files
        .map(file=>file.path), ['C:\\WINDOWS\\SysWOW64\\vcruntime140.dll'],
    'a 32-bit runtime on a 64-bit machine is in SysWOW64');
    assert.deepEqual(applyPackage(narrow.packages[0], narrow.files, 'x86').files
        .map(file=>file.path), ['C:\\WINDOWS\\system32\\vcruntime140.dll']);
});

test('two files of one key in a bootstrapper: the package takes the one of its size', async()=>{
    const x86 = cabinet({ 'vcruntime140.dll': new Uint8Array(30).fill(0x32) });
    const program = await bootstrapper({ wide: true, version: '14.0.1', size: 40, fill: 0x64 });
    const both = new Uint8Array(2 + x86.length + program.length);
    both.set(latin1('MZ'), 0);
    both.set(x86, 2);
    both.set(program, 2 + x86.length);
    const { packages, files } = await unpackRedistributable(both);
    assert.equal(files.get('vcruntime140.dll')?.length, 2);
    assert.equal(applyPackage(packages[0], files, 'amd64').files[0].bytes[0], 0x64);
});

test('an app\'s install scripts and the runtimes it carries are installed into its bottle',
    async()=>{
        const app = await mkdtemp(join(tmpdir(), 'redist-'));
        try
        {
            const vc = join(app, '_CommonRedist', 'vc');
            await mkdir(vc, { recursive: true });
            await mkdir(join(app, 'Engine', 'Prereq'), { recursive: true });
            await writeFile(join(vc, 'vc_redist.x64.exe'),
                await bootstrapper({ wide: true, version: '14.0.1', size: 40, fill: 1 }));
            await writeFile(join(vc, 'install x64.cmd'),
                '@ECHO OFF\r\nstart /w "" "%~dp0\\vc_redist.x64" /q /norestart\r\n');
            await writeFile(join(vc, 'installscript.vdf'), String.raw`"InstallScript"
{ "Run Process" {
  "x64" { "process 1" "%INSTALLDIR%\\_CommonRedist\\vc\\install x64.cmd" }
  "missing" { "process 1" "%INSTALLDIR%\\_CommonRedist\\vc\\gone.exe" }
} }`);
            await writeFile(join(app, 'game.vdf'), String.raw`"InstallScript"
{ "Registry" { "HKEY_LOCAL_MACHINE\\SOFTWARE\\Vendor" { "string" { "Dir" "%INSTALLDIR%" } } } }`);
            // The app's own prerequisite installer: a newer runtime, applied over the older.
            await writeFile(join(app, 'Engine', 'Prereq', 'Prereq.exe'), await bootstrapper(
                { wide: true, version: '14.24.2', size: 44, fill: 2, tool: false }));
            await writeFile(join(app, 'Setup.exe'), await gameSetup());

            const said = await installRedistributables(app,
                ['_CommonRedist\\vc\\installscript.vdf', 'game.vdf'], 'amd64');
            assert.deepEqual(said, [
                '_CommonRedist\\vc\\installscript.vdf: missing: '
                    + 'C:\\App\\_CommonRedist\\vc\\gone.exe is not in the app',
                '_CommonRedist\\vc\\vc_redist.x64.exe: 1 package(s), 1 file(s)',
                'Engine\\Prereq\\Prereq.exe: 1 package(s), 1 file(s), the app\'s own',
                'redistributables: 1 file(s), 5 registry value(s)',
            ], 'the batch file\'s program run; a setup installing elsewhere not');
            const runtime = await readFile(
                join(app, '.bottlify', 'drive_c', 'WINDOWS', 'system32', 'vcruntime140.dll'));
            assert.deepEqual([runtime.length, runtime[0]], [44, 2], 'the newer runtime\'s file');
            const hive = JSON.parse(
                await readFile(join(app, '.bottlify', 'registry.json'), 'utf8'));
            /** @param {string} path @param {string} name */
            const value = (path, name)=>path.split('\\').reduce((key, part)=>key.keys
                .find((/** @type {any} */ one)=>one.name === part), hive.roots
                .find((/** @type {any} */ root)=>root.id === HKLM).key)
                .values.find((/** @type {any} */ one)=>one.name === name).data;
            assert.deepEqual(value('SOFTWARE\\VC\\Runtimes\\x64', 'Version'),
                [...latin1('14.24.2\0')], 'and its registry values');
            // "On 64 bit Windows, Steam writes to the Wow6432Node path in the registry"
            // (Steamworks' InstallScripts page).
            assert.deepEqual(value('SOFTWARE\\Wow6432Node\\Vendor', 'Dir'),
                [...latin1('C:\\App\0')]);
            assert.equal(existsSync(join(app, '.bottlify', 'drive_c', 'Program Files')), false);

            // A 32-bit machine has no 64-bit runtime: the scripts' registry alone.
            await rm(join(app, '.bottlify'), { recursive: true });
            const narrow = await installRedistributables(app, ['game.vdf'], 'x86');
            assert.equal(narrow.at(-1), 'redistributables: 0 file(s), 1 registry value(s)');
            const own = JSON.parse(await readFile(join(app, '.bottlify', 'registry.json'), 'utf8'));
            assert.deepEqual(own.roots[0].key.keys[0].keys.map((/** @type {any} */ key)=>key.name),
                ['Vendor'], 'which has one view');
        }
        finally
        {
            await rm(app, { recursive: true, force: true });
        }
    });

test('a Steam app installs on the machine it is told, whatever its program\'s width', async()=>{
    const app = await mkdtemp(join(tmpdir(), 'redist-'));
    try
    {
        const vc = join(app, '_CommonRedist', 'vc');
        await mkdir(vc, { recursive: true });
        await writeFile(join(vc, 'vc_redist.x64.exe'),
            await bootstrapper({ wide: true, version: '14.0.1', size: 40, fill: 1 }));
        await writeFile(join(vc, 'installscript.vdf'), String.raw`"InstallScript"
{ "Run Process" { "x64" { "process 1" "%INSTALLDIR%\\_CommonRedist\\vc\\vc_redist.x64.exe" } } }`);
        // A 32-bit program: on its own it makes the machine a 32-bit one.
        await writeFile(join(app, 'game.exe'), peImage(0x14c));
        const shared = ['_CommonRedist\\vc\\installscript.vdf',
            '_CommonRedist\\vc\\vc_redist.x64.exe'];
        const narrow = await installSteamRedistributables(app, { shared, executable: 'game.exe' });
        assert.match(String(narrow.at(-1)), /^redistributables: 0 file\(s\)/,
            'by its program, a 32-bit machine: no 64-bit runtime');
        await rm(join(app, '.bottlify'), { recursive: true, force: true });
        const wide = await installSteamRedistributables(app,
            { shared, executable: 'game.exe', machine: 'amd64' });
        assert.match(String(wide.at(-1)), /^redistributables: 1 file\(s\)/,
            'told a 64-bit machine, which holds both widths: the 64-bit runtime too');
    }
    finally
    {
        await rm(app, { recursive: true, force: true });
    }
});

/**
 * A package of the given tables, its columns named.
 *
 * @param {Record<string, [string[], any[][]]>} tables
 */
const packageOf = tables=>({ table: (/** @type {string} */ table)=>(tables[table]
    ? { columns: tables[table][0].map(name=>({ name })), rows: tables[table][1] } : null) });

test('a package\'s keys go into its component\'s view of a 64-bit machine\'s registry', ()=>{
    const COMPONENT_64BIT = 0x100;
    const db = packageOf({
        Directory: [['Directory', 'Directory_Parent', 'DefaultDir'], [
            ['TARGETDIR', null, 'SourceDir'], ['SystemFolder', 'TARGETDIR', '.'],
            ['System64Folder', 'TARGETDIR', '.']]],
        Component: [['Component', 'Directory_', 'Attributes', 'Condition'], [
            ['Narrow', 'SystemFolder', 0, null],
            ['Wide', 'System64Folder', COMPONENT_64BIT, null]]],
        Registry: [['Registry', 'Root', 'Key', 'Name', 'Value', 'Component_'], [
            ['r1', 2, 'SOFTWARE\\Vendor', 'Of', 'narrow', 'Narrow'],
            ['r2', 2, 'SOFTWARE\\Vendor', 'Of', 'wide', 'Wide'],
            ['r3', 0, 'CLSID\\{1}', null, 'narrow', 'Narrow'],
            ['r4', 0, '.ext', null, 'narrow', 'Narrow'],
            ['r5', 1, 'Software\\Vendor', 'Of', 'narrow', 'Narrow']]],
    });
    const keys = (/** @type {'x86' | 'amd64'} */ machine)=>
        applyPackage(db, new Map(), machine).registry.map(({ key })=>key);
    assert.deepEqual(keys('amd64'), ['SOFTWARE\\Wow6432Node\\Vendor', 'SOFTWARE\\Vendor',
        'Wow6432Node\\CLSID\\{1}', '.ext', 'Software\\Vendor']);
    assert.deepEqual(keys('x86'),
        ['SOFTWARE\\Vendor', 'CLSID\\{1}', '.ext', 'Software\\Vendor'],
        'a 32-bit machine has one view, and no 64-bit component');
});

test('a package\'s conditions read the machine as Windows Installer describes it', ()=>{
    const conditions = ['VersionNT64 = 601', 'Msix64 = 6', 'Msix64 >= 601', 'Intel', 'NOT Intel',
        'VersionNT = 601 AND WindowsBuild = 7601', 'ProgramFilesFolder ~= "C:\\Program Files\\"',
        'ServicePackLevel = 1', 'Privileged AND ALLUSERS = 1'];
    const db = packageOf({
        Directory: [['Directory', 'Directory_Parent', 'DefaultDir'], [
            ['TARGETDIR', null, 'SourceDir'], ['WindowsFolder', 'TARGETDIR', '.']]],
        Component: [['Component', 'Directory_', 'Attributes', 'Condition'],
            conditions.map((condition, at)=>[`c${at}`, 'WindowsFolder', 0, condition])],
        Registry: [['Registry', 'Root', 'Key', 'Name', 'Value', 'Component_'],
            conditions.map((_, at)=>[`r${at}`, 1, 'Software\\On', String(at), 'yes', `c${at}`])],
    });
    const held = (/** @type {'x86' | 'amd64'} */ machine)=>
        applyPackage(db, new Map(), machine).registry.map(({ name })=>conditions[Number(name)]);
    assert.deepEqual(held('amd64'), ['VersionNT64 = 601', 'Msix64 = 6', 'Intel',
        'VersionNT = 601 AND WindowsBuild = 7601', 'ServicePackLevel = 1',
        'Privileged AND ALLUSERS = 1'], 'Msix64 is the processor\'s level, Intel set beside it');
    assert.deepEqual(held('x86'), ['Intel', 'VersionNT = 601 AND WindowsBuild = 7601',
        'ProgramFilesFolder ~= "C:\\Program Files\\"', 'ServicePackLevel = 1',
        'Privileged AND ALLUSERS = 1']);
});

/** A PE image of a machine, as much of one as says which. @param {number} machine */
function peImage(machine){
    const bytes = new Uint8Array(0x100);
    const view = new DataView(bytes.buffer);
    view.setUint32(0x3c, 0x80, true);
    view.setUint16(0x84, machine, true);
    return bytes;
}

/**
 * DirectX's cabinets as the June 2010 runtime lays them out: a 32-bit one whose
 * Windows NT INF installs into system32 or, on a 64-bit machine, SysWOW64,
 * beside its 9x INF; a 64-bit one with its own section and a COM server.
 */
function directxCabinets(){
    const x86 = cabinet({
        'X3DAudio1_7.dll': peImage(0x14c),
        'X3DAudio1_7_x86.inf': latin1([
            '[Version]', 'Signature = "$Windows NT$"', '',
            '[DestinationDirs]', 'DefaultDestDir = 11', 'DirectX_SysWOW64 = 10,SysWOW64', '',
            '[x86_Install]', 'CopyFiles = DirectX_System', '[x64_Install]',
            'CopyFiles = DirectX_SysWOW64', '[DirectX_System]', 'X3DAudio1_7.dll',
            '[DirectX_SysWOW64]', 'X3DAudio1_7.dll ; the same file'].join('\r\n')),
        'X3DAudio1_7_w9x.inf': latin1(['[Version]', 'Signature = "$CHICAGO$"',
            '[DestinationDirs]', 'DefaultDestDir = 11', '[DefaultInstall]',
            'CopyFiles = Files', '[Files]', 'X3DAudio1_7.dll'].join('\n')),
    });
    const x64 = cabinet({
        'XAudio2_7.dll': peImage(0x8664),
        'XAudio2_7_x64.inf': latin1(['[Version]', 'Signature = "$Windows NT$"',
            '[DestinationDirs]', 'DirectX_System = 11', '[DefaultInstall]',
            'CopyFiles = DirectX_System', '[DirectX_System]', 'XAudio2_7.dll',
            '[DllRegisterServer]', '%11%\\XAudio2_7.dll'].join('\n')),
    });
    return [x86, x64];
}

test('an INF is its sections, comments and blank lines dropped', ()=>{
    const inf = redist.parseInf(
        '; head\r\n[Version]\r\nSignature = "$Windows NT$" ; why\r\n\r\n[A]\r\nb\r\n');
    assert.deepEqual([...inf], [['version', ['Signature = "$Windows NT$"']], ['a', ['b']]]);
});

test('DirectX\'s cabinets are installed by their Windows NT INFs for the machine', ()=>{
    const narrow = redist.directxFiles(directxCabinets(), 'x86');
    assert.deepEqual(narrow.files.map(file=>file.path),
        ['C:\\WINDOWS\\system32\\X3DAudio1_7.dll'],
        'a 32-bit machine takes the 32-bit section, and no 64-bit image');
    assert.deepEqual(narrow.unregistered, []);
    const wide = redist.directxFiles(directxCabinets(), 'amd64');
    assert.deepEqual(wide.files.map(file=>file.path).sort(), [
        'C:\\WINDOWS\\SysWOW64\\X3DAudio1_7.dll', 'C:\\WINDOWS\\system32\\XAudio2_7.dll']);
    assert.deepEqual(wide.unregistered, ['XAudio2_7.dll'], 'a COM server named, not registered');
    assert.deepEqual(redist.directxFiles([latin1('not a cabinet')], 'x86').files, []);
});

/** Steam's DirectX script, as the redistributables' depot carries it. */
const DIRECTX_SCRIPT = String.raw`"installscript"
{ "Run Process" { "dxsetup" {
  "process 1" "%INSTALLDIR%\\_CommonRedist\\DirectX\\Jun2010\\DXSETUP.exe"
  "command 1" "/silent" } } }`;

test('Steam\'s DirectX step installs what its setup\'s cabinets hold, in a directory', async()=>{
    const app = await mkdtemp(join(tmpdir(), 'redist-'));
    try
    {
        const dx = join(app, '_CommonRedist', 'DirectX', 'Jun2010');
        await mkdir(dx, { recursive: true });
        await writeFile(join(dx, 'DXSETUP.exe'), peImage(0x14c));
        const [x86, x64] = directxCabinets();
        await writeFile(join(dx, 'Feb2010_X3DAudio_x86.cab'), x86);
        await writeFile(join(dx, 'Jun2010_XAudio_x64.cab'), x64);
        await writeFile(join(dx, 'installscript.vdf'), DIRECTX_SCRIPT);
        const said = await installRedistributables(app,
            ['_CommonRedist\\DirectX\\Jun2010\\installscript.vdf'], 'x86');
        assert.deepEqual(said, [
            '_CommonRedist\\DirectX\\Jun2010\\DXSETUP.exe: 1 file(s) by its cabinets\' INFs',
            'redistributables: 1 file(s), 0 registry value(s)',
        ]);
        assert.ok(existsSync(join(app, '.bottlify', 'drive_c', 'WINDOWS', 'system32',
            'X3DAudio1_7.dll')));
    }
    finally
    {
        await rm(app, { recursive: true, force: true });
    }
});

test('a COM server DirectX\'s INF registers is left to RunOnce, regsvr32 at the next start',
    async()=>{
        const app = await mkdtemp(join(tmpdir(), 'redist-'));
        try
        {
            const dx = join(app, '_CommonRedist', 'DirectX', 'Jun2010');
            await mkdir(dx, { recursive: true });
            await writeFile(join(dx, 'DXSETUP.exe'), peImage(0x14c));
            const [x86, x64] = directxCabinets();
            await writeFile(join(dx, 'Feb2010_X3DAudio_x86.cab'), x86);
            await writeFile(join(dx, 'Jun2010_XAudio_x64.cab'), x64);
            await writeFile(join(dx, 'installscript.vdf'), DIRECTX_SCRIPT);
            const said = await installRedistributables(app,
                ['_CommonRedist\\DirectX\\Jun2010\\installscript.vdf'], 'amd64');
            assert.deepEqual(said.at(-1), 'redistributables: 2 file(s), 1 registry value(s)');
            assert.ok(said.some(line=>/registered at the next start: XAudio2_7\.dll/.test(line)),
                said.join('\n'));
            const hive = JSON.parse(await readFile(join(app, '.bottlify', 'registry.json'),
                'utf8'));
            /** @type {any} */
            let key = hive.roots.find((/** @type {any} */ root)=>root.id === 0x80000002).key;
            for (const part of ['Software', 'Microsoft', 'Windows', 'CurrentVersion', 'RunOnce'])
            {
                key = key.keys.find((/** @type {any} */ one)=>one.name === part);
            }
            assert.deepEqual(key.values.map((/** @type {any} */ value)=>[value.name, value.type,
                String.fromCharCode(...value.data)]), [['C:\\WINDOWS\\system32\\XAudio2_7.dll', 1,
                'regsvr32.exe /s "C:\\WINDOWS\\system32\\XAudio2_7.dll"\0']]);
        }
        finally
        {
            await rm(app, { recursive: true, force: true });
        }
    });

test('a package that lays DirectX\'s setup down has its cabinets installed, as its action does',
    async()=>{
        // XNA Framework 4.0's package carries DirectX's setup and X3DAudio's
        // cabinet for a custom action to run; its assemblies import X3DAudio.
        const app = await mkdtemp(join(tmpdir(), 'redist-'));
        try
        {
            const [x86] = directxCabinets();
            await writeFile(join(app, 'runtime.msi'),
                await runtimeWithDirectX(peImage(0x14c), x86));
            await writeFile(join(app, 'installscript.vdf'), String.raw`"installscript"
{ "run process" { "runtime" {
    "process 1" "%windir%\\system32\\msiexec.exe"
    "command 1" "/package \"%INSTALLDIR%\\runtime.msi\" /passive" } } }`);
            const said = await installRedistributables(app, ['installscript.vdf'], 'x86');
            assert.ok(said.some(line=>/runtime\.msi: DirectX's setup it lays down, 1 file/.test(line)),
                said.join('\n'));
            assert.ok(existsSync(join(app, '.bottlify', 'drive_c', 'WINDOWS', 'system32',
                'X3DAudio1_7.dll')), 'the cabinet\'s library is in the system folder');
            assert.ok(existsSync(join(app, '.bottlify', 'drive_c', 'Program Files', 'DX Redist',
                'DXSETUP.exe')), 'and the package\'s own files where it put them');
        }
        finally
        {
            await rm(app, { recursive: true, force: true });
        }
    });

test('the DirectX step runs over a bottle a browser writes in place: the tree alone', async()=>{
    const [x86, x64] = directxCabinets();
    /** @type {Map<string, Uint8Array>} */
    const files = new Map([
        ['_CommonRedist\\DirectX\\Jun2010\\DXSETUP.exe', peImage(0x14c)],
        ['_CommonRedist\\DirectX\\Jun2010\\Feb2010_X3DAudio_x86.cab', x86],
        ['_CommonRedist\\DirectX\\Jun2010\\Jun2010_XAudio_x64.cab', x64],
        ['_CommonRedist\\DirectX\\Jun2010\\installscript.vdf', latin1(DIRECTX_SCRIPT)],
        // A cabinet elsewhere is not the setup's.
        ['Other\\Feb2010_X3DAudio_x86.cab', x86],
    ]);
    const tree = {
        list: async()=>[...files.keys()],
        read: async(/** @type {string} */ path)=>/** @type {Uint8Array} */ (files.get(path)),
        write: async(/** @type {string} */ path, /** @type {Uint8Array} */ bytes)=>{
            files.set(path, bytes);
        },
    };
    const said = await redist.installRedistributables(tree,
        ['_CommonRedist\\DirectX\\Jun2010\\installscript.vdf'], 'amd64');
    assert.equal(said[0], '_CommonRedist\\DirectX\\Jun2010\\DXSETUP.exe: 2 file(s) by its '
        + 'cabinets\' INFs, registered at the next start: XAudio2_7.dll');
    assert.deepEqual([...files.keys()].filter(path=>path.startsWith('.bottlify')).sort(), [
        '.bottlify\\drive_c\\WINDOWS\\SysWOW64\\X3DAudio1_7.dll',
        '.bottlify\\drive_c\\WINDOWS\\system32\\XAudio2_7.dll',
        '.bottlify\\registry.json',
    ]);
});

test('a program the app carries that is not read as an installer is passed over, said', async()=>{
    const packed = cabinet({ 'note.txt': new Uint8Array(40_000).fill(7) });
    // A data block whose bytes are not the ones its checksum was taken over.
    packed[packed.length - 10] ^= 0xff;
    /** @type {Map<string, Uint8Array>} */
    const files = new Map([
        ['Binaries\\Tool.exe', Uint8Array.from([...peImage(0x14c), ...packed])],
        ['game.vdf', latin1('"InstallScript"\n{\n}\n')],
    ]);
    const tree = {
        list: async()=>[...files.keys()],
        read: async(/** @type {string} */ path)=>/** @type {Uint8Array} */ (files.get(path)),
        write: async(/** @type {string} */ path, /** @type {Uint8Array} */ bytes)=>{
            files.set(path, bytes);
        },
    };
    const said = await redist.installRedistributables(tree, ['game.vdf'], 'x86');
    assert.ok(said.some(line=>line.startsWith('Binaries\\Tool.exe: not read as an installer (')),
        said.join('\n'));
});

test('DirectX setup installs its optional packages alone, not the system it carries', async()=>{
    const [x86] = directxCabinets();
    /** @type {Map<string, Uint8Array>} */
    const files = new Map([
        ['_CommonRedist\\DirectX\\DXSETUP.exe', peImage(0x14c)],
        // dxnt.cab carries the system's own DirectX for a system before XP.
        ['_CommonRedist\\DirectX\\dxnt.cab', x86],
        ['_CommonRedist\\DirectX\\installscript.vdf', latin1(DIRECTX_SCRIPT
            .replace(/Jun2010\\\\/g, ''))],
    ]);
    const tree = {
        list: async()=>[...files.keys()],
        read: async(/** @type {string} */ path)=>/** @type {Uint8Array} */ (files.get(path)),
        write: async(/** @type {string} */ path, /** @type {Uint8Array} */ bytes)=>{
            files.set(path, bytes);
        },
    };
    const said = await redist.installRedistributables(tree,
        ['_CommonRedist\\DirectX\\installscript.vdf'], 'x86');
    assert.deepEqual([...files.keys()].filter(path=>path.startsWith('.bottlify')), [],
        said.join('\n'));
});

test('a DirectX INF\'s folder below a directory id may be quoted', ()=>{
    const packed = cabinet({
        'a.dll': peImage(0x14c),
        'a.inf': latin1(['[Version]', 'Signature = "$Windows NT$"', '[DestinationDirs]',
            'Cached = 10,"Driver Cache\\i386"', '[DefaultInstall]', 'CopyFiles = Cached',
            '[Cached]', 'a.dll'].join('\n')),
    });
    assert.deepEqual(redist.directxFiles([packed], 'x86').files.map(file=>file.path),
        ['C:\\WINDOWS\\Driver Cache\\i386\\a.dll']);
});

test('a package\'s Win32 assemblies go into the side-by-side store, read as the activation '
    + 'context reads it', ()=>{
    /** @param {string[]} columns @param {any[][]} rows */
    const table = (columns, rows)=>({ columns: columns.map(name=>({ name })), rows });
    const CRT = 'x86_microsoft.vc90.crt_1fc8b3b9a1e18e3b_9.0.30729.1_none_e163563597edeada';
    const POLICY = 'x86_policy.9.0.microsoft.vc90.crt_1fc8b3b9a1e18e3b_9.0.30729.1_none_'
        + '8550c6b5d18a9128';
    const tables = new Map([
        ['Directory', table(['Directory', 'Directory_Parent', 'DefaultDir'], [
            ['TARGETDIR', null, 'SourceDir'], ['WindowsFolder', 'TARGETDIR', '.'],
            ['WinSxS', 'WindowsFolder', 'winsxs'], ['crt', 'WinSxS', CRT],
            ['policy', 'WinSxS', POLICY]])],
        ['Component', table(['Component', 'Directory_', 'Attributes', 'Condition'], [
            ['Crt', 'crt', 0, null], ['Policy', 'policy', 0, null],
            ['Plain', 'WindowsFolder', 0, null]])],
        ['File', table(['File', 'Component_', 'FileName', 'FileSize'], [
            ['msvcr90', 'Crt', 'msvcr90.dll', 3],
            ['crtManifest', 'Crt', 'x86_Microsoft.VC90.CRT_x-ww.manifest', 2],
            ['policyFile', 'Policy', '9.0.30729.1.policy', 1],
            ['plain', 'Plain', 'readme.txt', 1]])],
        ['MsiAssembly', table(['Component_', 'Feature_', 'File_Manifest', 'File_Application',
            'Attributes'], [['Crt', 'F', 'crtManifest', null, 1],
            ['Policy', 'F', 'policyFile', null, 1]])],
    ]);
    const db = { table: (/** @type {string} */ name)=>tables.get(name) ?? null };
    const files = new Map([['msvcr90', [Uint8Array.of(1, 2, 3)]],
        ['crtmanifest', [Uint8Array.of(4, 5)]], ['policyfile', [Uint8Array.of(6)]],
        ['plain', [Uint8Array.of(7)]]]);
    const paths = applyPackage(db, files, 'x86').files.map(file=>file.path).sort();
    assert.deepEqual(paths, [
        `C:\\WINDOWS\\WinSxS\\Manifests\\${CRT}.manifest`,
        `C:\\WINDOWS\\WinSxS\\Policies\\${POLICY}\\9.0.30729.1.policy`,
        `C:\\WINDOWS\\WinSxS\\${CRT}\\msvcr90.dll`,
        `C:\\WINDOWS\\WinSxS\\${CRT}\\x86_Microsoft.VC90.CRT_x-ww.manifest`,
        'C:\\WINDOWS\\readme.txt',
    ].sort());
});

test('a package\'s .NET assemblies go into the global assembly cache of their runtime', ()=>{
    // XNA Framework 4.0's: global assemblies (Attributes 0), their components'
    // Directory a folder of Program Files nobody looks an assembly up in.
    /** @param {string[]} columns @param {any[][]} rows */
    const table = (columns, rows)=>({ columns: columns.map(name=>({ name })), rows });
    /** @param {string} component @param {Record<string, string>} values */
    const named = (component, values)=>Object.entries(values)
        .map(([name, value])=>[component, name, value]);
    const four = managedExe({ runtime: 'v4.0.30319' });
    const two = managedExe({ runtime: 'v2.0.50727' });
    const tables = new Map([
        ['Directory', table(['Directory', 'Directory_Parent', 'DefaultDir'], [
            ['TARGETDIR', null, 'SourceDir'], ['ProgramFilesFolder', 'TARGETDIR', '.'],
            ['Xna', 'ProgramFilesFolder', 'kxz928nt|Microsoft XNA']])],
        ['Component', table(['Component', 'Directory_', 'Attributes', 'Condition', 'KeyPath'], [
            ['Game', 'Xna', 0, null, 'gameDll'], ['Storage', 'Xna', 0, null, 'storageDll'],
            ['Old', 'Xna', 0, null, 'oldDll']])],
        ['File', table(['File', 'Component_', 'FileName', 'FileSize'], [
            ['gameDll', 'Game', 'Microsoft.Xna.Framework.Game.dll', four.length],
            ['storageDll', 'Storage', 'Microsoft.Xna.Framework.Storage.dll', four.length],
            ['oldDll', 'Old', 'Old.dll', two.length]])],
        ['MsiAssembly', table(['Component_', 'Feature_', 'File_Manifest', 'File_Application',
            'Attributes'], [['Game', 'F', null, null, 0], ['Storage', 'F', null, null, 0],
            ['Old', 'F', null, null, 0]])],
        ['MsiAssemblyName', table(['Component_', 'Name', 'Value'], [
            ...named('Game', { name: 'Microsoft.Xna.Framework.Game', version: '4.0.0.00000',
                culture: 'neutral', publicKeyToken: '842CF8BE1DE50553',
                processorArchitecture: 'x86' }),
            ...named('Storage', { name: 'Microsoft.Xna.Framework.Storage', version: '4.0.0.0',
                culture: 'neutral', publicKeyToken: '842CF8BE1DE50553',
                processorArchitecture: 'MSIL' }),
            ...named('Old', { name: 'Old', version: '1.2.3.4', culture: 'en-US',
                publicKeyToken: 'ABCDEF0123456789' })])],
    ]);
    const db = { table: (/** @type {string} */ name)=>tables.get(name) ?? null };
    const files = new Map([['gamedll', [four]], ['storagedll', [four]], ['olddll', [two]]]);
    const paths = applyPackage(db, files, 'x86').files.map(file=>file.path).sort();
    assert.deepEqual(paths, [
        'C:\\WINDOWS\\Microsoft.NET\\assembly\\GAC_32\\Microsoft.Xna.Framework.Game'
            + '\\v4.0_4.0.0.0__842cf8be1de50553\\Microsoft.Xna.Framework.Game.dll',
        'C:\\WINDOWS\\Microsoft.NET\\assembly\\GAC_MSIL\\Microsoft.Xna.Framework.Storage'
            + '\\v4.0_4.0.0.0__842cf8be1de50553\\Microsoft.Xna.Framework.Storage.dll',
        'C:\\WINDOWS\\assembly\\GAC_MSIL\\Old\\1.2.3.4_en-US_abcdef0123456789\\Old.dll',
    ].sort(), 'CLR 4\'s cache for a v4 assembly, CLR 2\'s for a v2 one, by architecture');
});

test('a Registry value naming a directory is its path and a backslash, as Installer formats it',
    ()=>{
        // XNA Framework 4.0's NativeLibraryPath: "[CommonV2Dir]", a Directory key.
        /** @param {string[]} columns @param {any[][]} rows */
        const table = (columns, rows)=>({ columns: columns.map(name=>({ name })), rows });
        const tables = new Map([
            ['Directory', table(['Directory', 'Directory_Parent', 'DefaultDir'], [
                ['TARGETDIR', null, 'SourceDir'], ['CommonFilesFolder', 'TARGETDIR', '.'],
                ['CommonV2Dir', 'CommonFilesFolder', 'xna|XNA']])],
            ['Component', table(['Component', 'Directory_', 'Attributes', 'Condition'],
                [['Path', 'CommonV2Dir', 0, null]])],
            ['Registry', table(['Registry', 'Root', 'Key', 'Name', 'Value', 'Component_'], [
                ['r1', 2, 'Software\\XNA', 'NativeLibraryPath', '[CommonV2Dir]', 'Path'],
                ['r2', 2, 'Software\\XNA', 'System', '[SystemFolder]x.dll', 'Path']])],
        ]);
        const db = { table: (/** @type {string} */ name)=>tables.get(name) ?? null };
        const { registry } = applyPackage(db, new Map(), 'x86');
        const text = (/** @type {Uint8Array} */ data)=>String.fromCharCode(...data).replace(/\0+$/, '');
        assert.deepEqual(registry.map(({ name, data })=>[name, text(data)]), [
            ['NativeLibraryPath', 'C:\\Program Files\\Common Files\\XNA\\'],
            ['System', 'C:\\WINDOWS\\system32\\x.dll'],
        ]);
    });
