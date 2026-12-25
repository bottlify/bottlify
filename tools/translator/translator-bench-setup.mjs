/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What `translator-bench.mjs` needs that the repository does not hold, made in DIR from pinned
 * sources on a clean x86-64 Linux: `DIR/qemu`, a user-mode QEMU that takes plugins, with its
 * plugin header; `DIR/programs`, SQLite's speedtest1 and Lua for Windows at both widths, with
 * the bench's own Lua script beside them, both in two threads of one program
 * (`programs/two-threads.c`), and a 64-bit program that lives in large
 * reservations (`programs/pieces.c`). A part that is there already is left as it is.
 *
 *     sudo apt-get install -y build-essential ninja-build pkg-config python3-venv \
 *         libglib2.0-dev gcc-mingw-w64 curl unzip
 *     node tools/translator/translator-bench-setup.mjs DIR [--qemu | --programs]
 *
 * The programs' bytes follow the compiler: counts are compared between trees over one DIR.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync }
    from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCES = /** @type {const} */ ({
    qemu: { url: 'https://download.qemu.org/qemu-8.2.2.tar.xz',
        sha256: '847346c1b82c1a54b2c38f6edbd85549edeb17430b7d4d3da12620e2962bc4f3' },
    sqlite: { url: 'https://www.sqlite.org/2025/sqlite-amalgamation-3500400.zip',
        sha256: '1d3049dd0f830a025a53105fc79fd2ab9431aea99e137809d064d8ee8356b032' },
    speedtest: { url: 'https://www.sqlite.org/2025/sqlite-src-3500400.zip',
        sha256: 'b7b4dc060f36053902fb65b344bbbed592e64b2291a26ac06fe77eec097850e9' },
    lua: { url: 'https://www.lua.org/ftp/lua-5.4.7.tar.gz',
        sha256: '9fbf5e28ef86c69858f6d3d34eccc32e911c1a28b4120ff3e84aaa70cfbf1e30' },
});
const COMPILERS = { 32: 'i686-w64-mingw32-gcc', 64: 'x86_64-w64-mingw32-gcc' };

/** @param {string} command @param {string[]} args @param {string} [cwd] */
const run = (command, args, cwd)=>{
    execFileSync(command, args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] });
};

/**
 * A source fetched, held to its hash and unpacked: the directory it made.
 * @param {keyof typeof SOURCES} name @param {string} work
 */
const unpacked = (name, work)=>{
    const { url, sha256 } = SOURCES[name];
    const into = join(work, name);
    mkdirSync(into);
    const file = join(into, /** @type {string} */ (url.split('/').pop()));
    run('curl', ['-fsSL', '-o', file, url]);
    const found = createHash('sha256').update(readFileSync(file)).digest('hex');
    if (found !== sha256)
    {
        throw new Error(`${url} is not the file it was: sha256 ${found}`);
    }
    file.endsWith('.zip') ? run('unzip', ['-q', file, '-d', into])
        : run('tar', ['xf', file, '-C', into]);
    rmSync(file);
    return join(into, readdirSync(into)[0]);
};

/** @param {string} out @param {string} work */
const makeQemu = (out, work)=>{
    const source = unpacked('qemu', work);
    const build = join(source, 'build');
    mkdirSync(build);
    run('../configure', ['--target-list=x86_64-linux-user', '--enable-plugins', '--disable-docs',
        '--disable-tools', '--disable-system', '--disable-werror'], build);
    run('ninja', ['-j', String(availableParallelism()), 'qemu-x86_64'], build);
    mkdirSync(out, { recursive: true });
    copyFileSync(join(build, 'qemu-x86_64'), join(out, 'qemu-x86_64'));
    copyFileSync(join(source, 'include/qemu/qemu-plugin.h'), join(out, 'qemu-plugin.h'));
};

/** @param {string} out @param {string} work */
const makePrograms = (out, work)=>{
    const sqlite = unpacked('sqlite', work);
    const speedtest = join(unpacked('speedtest', work), 'test', 'speedtest1.c');
    const lua = join(unpacked('lua', work), 'src');
    mkdirSync(out, { recursive: true });
    const luaFiles = readdirSync(lua).filter(name=>name.endsWith('.c') && name !== 'luac.c')
        .map(name=>join(lua, name));
    for (const [bits, compiler] of Object.entries(COMPILERS))
    {
        const common = ['-O2', '-static', '-s'];
        run(compiler, [...common, '-DSQLITE_THREADSAFE=0', '-DSQLITE_OMIT_LOAD_EXTENSION',
            '-DSQLITE_ENABLE_RTREE', `-I${sqlite}`, speedtest, join(sqlite, 'sqlite3.c'),
            '-o', join(out, `sqlite${bits}.exe`)]);
        run(compiler, [...common, ...luaFiles, '-o', join(out, `lua${bits}.exe`)]);
        run(compiler, [...common, '-DSQLITE_THREADSAFE=2', '-DSQLITE_OMIT_LOAD_EXTENSION',
            `-I${sqlite}`, `-I${lua}`,
            fileURLToPath(new URL('programs/two-threads.c', import.meta.url)),
            join(sqlite, 'sqlite3.c'), ...luaFiles.filter(name=>!name.endsWith(`${sep}lua.c`)),
            '-o', join(out, `threads${bits}.exe`)]);
    }
    run(COMPILERS[64], ['-O2', '-static', '-s', '-o', join(out, 'pieces64.exe'),
        fileURLToPath(new URL('programs/pieces.c', import.meta.url))]);
    copyFileSync(fileURLToPath(new URL('programs/frame.lua', import.meta.url)),
        join(out, 'frame.lua'));
};

const args = process.argv.slice(2);
const directory = args.find(arg=>!arg.startsWith('--'));
if (directory === undefined)
{
    console.error('usage: node tools/translator/translator-bench-setup.mjs DIR [--qemu | --programs]');
    process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), 'translator-bench-'));
try
{
    for (const [name, made, make] of /** @type {const} */ ([
        ['qemu', 'qemu-x86_64', makeQemu], ['programs', 'frame.lua', makePrograms]]))
    {
        const out = join(resolve(directory), name);
        if (args.some(arg=>arg.startsWith('--')) && !args.includes(`--${name}`))
        {
            continue;
        }
        if (existsSync(join(out, made)))
        {
            console.log(`${out}: there already`);
            continue;
        }
        make(out, work);
        console.log(`${out}: made`);
    }
}
finally
{
    rmSync(work, { recursive: true, force: true });
}
