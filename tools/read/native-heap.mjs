/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which native code held a renderer's live malloc and PartitionAlloc memory, read again
 * from the raw profile `game.mjs --native-heap S` keeps (`game-*-native-heap.json`), its
 * frames named from the symbols of the Electron build the run used (tools/run/electron-sym.mjs).
 *
 *   node tools/read/native-heap.mjs <game-*-native-heap.json> [--syms DIR] [--frames N] [--stacks N]
 */

import { existsSync, readFileSync } from 'node:fs';
import { SYMBOLS_DIR } from '../lib/electron-sym/where.mjs';
import { nameNativeHeap, nativeHeapLines } from '../lib/native-heap.mjs';

const argv = process.argv.slice(2);
const option = (/** @type {string} */ name, /** @type {string} */ fallback)=>
    (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const file = argv.find((one, i)=>!one.startsWith('--') && !argv[i - 1]?.startsWith('--'));
if (!file)
{
    console.log('usage: native-heap.mjs <game-*-native-heap.json>'
        + ' [--syms DIR] [--frames N] [--stacks N]');
    process.exit(1);
}
const raw = JSON.parse(readFileSync(file, 'utf8'));
const symbols = option('--syms', SYMBOLS_DIR);
if (!existsSync(symbols))
{
    // Without them every frame of the browser is an address: say so, not a list of hex.
    console.log(`not named: no breakpad symbols at ${symbols}`
        + ' (node tools/run/electron-sym.mjs fetch, or --syms DIR)');
    process.exit(1);
}
const named = await nameNativeHeap(raw, symbols);
for (const line of nativeHeapLines(named, { frames: Number(option('--frames', '40')),
    stacks: Number(option('--stacks', '10')) }))
{
    console.log(line);
}
