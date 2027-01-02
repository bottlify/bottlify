/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that makes one request, as a launcher does, and exits with the first dword of what
 * came back, or with the system's error where its request failed: through WinHTTP or WinINet.
 */

import { at, held, widthProgram } from './width-program.mjs';

/** UTF-16 with its end. @param {string} text */
const wide = text=>[...text, '\0'].flatMap(unit=>[unit.charCodeAt(0), 0]);

/**
 * @param {32 | 64} bits
 * @param {{ library: 'winhttp' | 'wininet', port: number, path: string, body?: string }} asked
 *     `body`: posted; none asks for it with GET. WinINet's goes by InternetOpenUrl, and has none
 */
export function httpProgram(bits, { library, port, path, body }){
    /** @param {import('./width-program.mjs').Writer} w */
    const failed = w=>{
        w.label('failed');
        w.call('GetLastError');
        w.fold();
        w.exit();
    };
    const KERNEL = ['GetLastError', 'ExitProcess'];
    if (library === 'wininet')
    {
        return widthProgram(bits, { imports: { 'WININET.dll': ['InternetOpenA', 'InternetOpenUrlA',
            'InternetReadFile'], 'KERNEL32.dll': KERNEL },
        text: { agent: 'launcher', url: `http://127.0.0.1:${port}${path}` },
        data: { session: 8, request: 8, got: 8, read: 8 } }, w=>{
            w.call('InternetOpenA', [at('agent'), 0, 0, 0, 0]);
            w.keep('session');
            w.call('InternetOpenUrlA', [held('session'), at('url'), 0, 0, 0, 0]);
            w.keep('request');
            w.test();
            w.jump('jz', 'failed');
            w.call('InternetReadFile', [held('request'), at('got'), 4, at('read')]);
            w.foldWord('got');
            w.exit();
            failed(w);
        });
    }
    return widthProgram(bits, { imports: { 'WINHTTP.dll': ['WinHttpOpen', 'WinHttpConnect',
        'WinHttpOpenRequest', 'WinHttpSendRequest', 'WinHttpReceiveResponse', 'WinHttpReadData'],
    'KERNEL32.dll': KERNEL },
    text: { body: body ?? '' },
    data: { session: 8, connection: 8, request: 8, got: 8, read: 8, server: wide('127.0.0.1'),
        verb: wide(body === undefined ? 'GET' : 'POST'), object: wide(path) } }, w=>{
        w.call('WinHttpOpen', [0, 1, 0, 0, 0]);
        w.keep('session');
        w.call('WinHttpConnect', [held('session'), at('server'), port, 0]);
        w.keep('connection');
        w.call('WinHttpOpenRequest', [held('connection'), at('verb'), at('object'), 0, 0, 0, 0]);
        w.keep('request');
        const length = body?.length ?? 0;
        w.call('WinHttpSendRequest', [held('request'), 0, 0, length > 0 ? at('body') : 0, length,
            length, 0]);
        w.test();
        w.jump('jz', 'failed');
        w.call('WinHttpReceiveResponse', [held('request'), 0]);
        w.test();
        w.jump('jz', 'failed');
        w.call('WinHttpReadData', [held('request'), at('got'), 4, at('read')]);
        w.foldWord('got');
        w.exit();
        failed(w);
    });
}
