#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Chrome-compatible launcher for the Electron build whose symbols are public, so a
 * native heap profile of its renderer can be named: `CDP_TEST_CHROME=<this file>`.
 * It passes the command line on, says "DevTools listening on" for the app's CDP
 * proxy (app/main.js) instead of Electron's own endpoint, and takes Electron down with it.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ELECTRON_BINARY } from './where.mjs';

if (!existsSync(ELECTRON_BINARY))
{
    process.stderr.write(`no Electron at ${ELECTRON_BINARY}: node tools/run/electron-sym.mjs fetch\n`);
    process.exit(1);
}
const args = process.argv.slice(2);
// A wasm trap is a signal there, and this Electron's renderer dies of it on Linux: memory is
// checked by code instead.
if (process.platform === 'linux')
{
    const at = args.findIndex(arg=>arg.startsWith('--js-flags='));
    const given = at < 0 ? '--js-flags=' : `${args.splice(at, 1)[0]} `;
    args.unshift(`${given}--wasm-enforce-bounds-checks`);
}
// Electron has no headless mode: the app opens its windows hidden instead.
const hidden = args.some(a=>a.startsWith('--headless'));
const app = fileURLToPath(new URL('./app', import.meta.url));
const child = spawn(ELECTRON_BINARY, [app, ...args.filter(a=>!a.startsWith('--headless'))], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CHROMIUM_SYM_HIDDEN: hidden ? '1' : '0' },
});
let browserPath = '';
child.stdout.on('data', data=>{
    for (const line of String(data).split('\n'))
    {
        const path = /^CHROMIUM_SYM_BROWSER (.*)/.exec(line);
        if (path)
        {
            browserPath = path[1];
        }
        const port = /^CHROMIUM_SYM_PROXY (\d+)/.exec(line);
        if (port)
        {
            process.stderr.write(`DevTools listening on ws://127.0.0.1:${port[1]}${browserPath}\n`);
        }
    }
});
child.stderr.on('data', data=>process.stderr.write(String(data).replace(/^DevTools listening on .*\n/m, '')));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'])
{
    process.on(signal, ()=>child.kill(/** @type {NodeJS.Signals} */ (signal)));
}
child.on('exit', code=>process.exit(code ?? 0));
