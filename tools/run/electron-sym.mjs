/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fetches the Electron release whose breakpad symbols are public, and its symbols, into
 * a cache outside the repository (tools/lib/electron-sym/where.mjs), and says how to run
 * a game in it: a Chromium whose native frames a heap profile can name (Chrome's own
 * symbols are not published for macOS).
 *
 *   node tools/run/electron-sym.mjs fetch     download and unpack what is missing
 *   node tools/run/electron-sym.mjs           where it is, and whether it is there
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CACHE_DIR, ELECTRON_BINARY, ELECTRON_DIR, PLATFORM, SYMBOLS_DIR, VERSION }
    from '../lib/electron-sym/where.mjs';

const RELEASE = `https://github.com/electron/electron/releases/download/v${VERSION}`;
const LAUNCHER = fileURLToPath(new URL('../lib/electron-sym/chromium-sym.mjs', import.meta.url));

/** Downloads one archive of the release and unpacks it into `dir`. @param {string} name @param {string} dir */
function fetchArchive(name, dir){
    const zip = join(CACHE_DIR, name);
    console.log(`fetching ${RELEASE}/${name}`);
    execFileSync('curl', ['-fL', '--retry', '3', '-o', zip, `${RELEASE}/${name}`],
        { stdio: 'inherit' });
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    // ditto keeps an app bundle's symlinks and modes on macOS; unzip elsewhere.
    execFileSync(...process.platform === 'darwin'
        ? /** @type {const} */ (['ditto', ['-x', '-k', zip, dir]])
        : /** @type {const} */ (['unzip', ['-q', zip, '-d', dir]]), { stdio: 'inherit' });
    rmSync(zip);
}

if (process.argv[2] === 'fetch')
{
    mkdirSync(CACHE_DIR, { recursive: true });
    if (!existsSync(ELECTRON_BINARY))
    {
        fetchArchive(`electron-v${VERSION}-${PLATFORM}.zip`, ELECTRON_DIR);
    }
    if (!existsSync(SYMBOLS_DIR))
    {
        fetchArchive(`electron-v${VERSION}-${PLATFORM}-symbols.zip`, join(SYMBOLS_DIR, '..'));
    }
}
const ready = existsSync(ELECTRON_BINARY) && existsSync(SYMBOLS_DIR);
console.log(`Electron ${VERSION} (${PLATFORM}) in ${CACHE_DIR}: ${ready ? 'ready'
    : 'missing (node tools/run/electron-sym.mjs fetch)'}`);
console.log(`run a game in it:  CDP_TEST_CHROME=${LAUNCHER} node tools/run/game.mjs <id> --native-heap S ...`);
process.exit(ready ? 0 : 1);
