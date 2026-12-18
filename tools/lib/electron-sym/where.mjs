/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the Electron build with public breakpad symbols lives: outside the repository,
 * fetched by `tools/run/electron-sym.mjs fetch`. One Electron version, because its
 * symbols must match the binary byte for byte.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

export const VERSION = '45.8.1';

/** The release's platform name for this machine, as Electron names its archives. */
export const PLATFORM = `${process.platform}-${process.arch}`;

/** The cache: ELECTRON_SYM_DIR, or ~/.cache/bottlify/electron-sym-<version>. */
export const CACHE_DIR = process.env.ELECTRON_SYM_DIR
    ?? join(homedir(), '.cache', 'bottlify', `electron-sym-${VERSION}`);

/** The unpacked electron-v<version>-<platform>.zip. */
export const ELECTRON_DIR = join(CACHE_DIR, 'electron');

/** Its symbols: <dir>/<module>/<uuid>/<module>.sym, as the -symbols.zip lays them out. */
export const SYMBOLS_DIR = join(CACHE_DIR, 'symbols', 'breakpad_symbols');

/** The Electron executable inside ELECTRON_DIR. */
export const ELECTRON_BINARY = process.platform === 'darwin'
    ? join(ELECTRON_DIR, 'Electron.app', 'Contents', 'MacOS', 'Electron')
    : join(ELECTRON_DIR, process.platform === 'win32' ? 'electron.exe' : 'electron');
