#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * No function of Windows' is given to every Windows unseen: a program learns where it runs by
 * asking for a name (`common/exports-since.js`). Every export of the libraries listed here is one
 * of three: dated in that table; `old`, there on XP by its page or its service packs; `undated`,
 * whose release nobody has looked up yet, given to all and said by number, `--list` by name. A new
 * export is dated or put in a list by hand; `undated` only shrinks. Names that came together are
 * there together or not at all.
 *
 *     node tools/checks/check-export-releases.mjs [--list]
 */

import '../../modules/cork/src/testing/workspace.preload.js';
import { readFileSync } from 'node:fs';
import { ALWAYS_LOADED, createApp } from '../../modules/core/src/app.js';
import { EXPORTS_SINCE } from '../../modules/core/src/layers/win32/common/exports-since.js';
import { libraryPlaces } from '../../modules/core/src/process/library-layout.js';
import { widthProgram } from '../fixtures/width-program.mjs';
import { isMain } from '../lib/common.mjs';

const LISTS = new URL('./export-releases.json', import.meta.url);
/** What one release brought at once, a part of it no use without the rest. */
export const TOGETHER = [
    ['VirtualAlloc2', 'MapViewOfFile3', 'UnmapViewOfFile2'],
    ['InitializeSRWLock', 'AcquireSRWLockExclusive', 'ReleaseSRWLockExclusive',
        'AcquireSRWLockShared', 'ReleaseSRWLockShared'],
    ['InitializeConditionVariable', 'SleepConditionVariableCS', 'SleepConditionVariableSRW',
        'WakeConditionVariable', 'WakeAllConditionVariable'],
    ['InitializeProcThreadAttributeList', 'UpdateProcThreadAttribute',
        'DeleteProcThreadAttributeList'],
    ['AddDllDirectory', 'RemoveDllDirectory', 'SetDefaultDllDirectories'],
];

/** @typedef {{ old: string[], undated: string[] }} Lists */

/**
 * What is wrong with a library's exports: a name in no list or in two, one listed that is not
 * exported, a group in part.
 *
 * @param {string} library @param {ReadonlySet<string>} exported
 * @param {Lists} lists @param {readonly string[]} dated
 */
export function faults(library, exported, { old, undated }, dated){
    /** @type {Map<string, string[]>} */
    const held = new Map();
    for (const [list, names] of Object.entries({ old, undated, 'exports-since.js': dated }))
    {
        names.forEach(name=>held.set(name, [...held.get(name) ?? [], list]));
    }
    return [
        ...[...exported].filter(name=>!held.has(name)).map(name=>`${library}!${name}: say which`
            + ' Windows brought it, in exports-since.js, or put it in export-releases.json'),
        ...[...held].filter(([name])=>!exported.has(name)).map(([name, lists])=>
            `${library}!${name}: in ${lists.join(' and ')}, and not exported`),
        ...[...held].filter(([, lists])=>lists.length > 1).map(([name, lists])=>
            `${library}!${name}: in ${lists.join(' and ')}`),
        ...TOGETHER.filter(group=>group.some(name=>exported.has(name))
            && !group.every(name=>exported.has(name))).map(group=>`${library}: ${group
            .filter(name=>!exported.has(name)).join(', ')} came with ${group
            .filter(name=>exported.has(name)).join(', ')} and is not there`),
    ];
}

/**
 * Every library's exports on the newest Windows, both widths' together.
 *
 * @returns {Promise<Map<string, Set<string>>>}
 */
async function exportsOfAll(){
    /** @type {Map<string, Set<string>>} */
    const all = new Map();
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        const app = await createApp(/** @type {any} */ ({
            executable: widthProgram(bits, { imports: { 'KERNEL32.dll': ['ExitProcess'] } },
                w=>w.exit()),
            windows: 'win10',
            libraryPlaces: { ...libraryPlaces(bits), async measure(/** @type {any[]} */ records){
                // The libraries every process has are made before any other, there as here.
                const first = ALWAYS_LOADED.map(name=>records.find(record=>
                    record.name.toLowerCase() === `${name}.dll`));
                for (const record of new Set([...first, ...records]))
                {
                    await record.bring?.();
                    const names = all.get(record.name) ?? new Set();
                    record.exportNames().forEach((/** @type {string} */ name)=>names.add(name));
                    all.set(record.name, names);
                }
            } },
        }));
        await app.dispose();
    }
    return all;
}

if (isMain(import.meta.url))
{
    /** @type {Record<string, Lists>} */
    const lists = JSON.parse(readFileSync(LISTS, 'utf8'));
    const exported = await exportsOfAll();
    const wrong = [...new Set([...Object.keys(lists), ...Object.keys(EXPORTS_SINCE)])]
        .flatMap(library=>faults(library, exported.get(library) ?? new Set(),
            lists[library] ?? { old: [], undated: [] },
            Object.values(EXPORTS_SINCE[library] ?? {}).flat()));
    wrong.forEach(line=>console.error(line));
    const undated = Object.entries(lists).filter(([, { undated: names }])=>names.length > 0);
    console.log(`export releases: ${wrong.length} wrong; given to every Windows undated: ${undated
        .map(([library, { undated: names }])=>`${library} ${names.length}`).join(', ')};`
        + ` ${exported.size - Object.keys(lists).length} libraries not looked at`);
    if (process.argv.includes('--list'))
    {
        undated.forEach(([library, { undated: names }])=>
            console.log(`${library}: ${names.join(' ')}`));
    }
    process.exit(wrong.length > 0 ? 1 : 0);
}
