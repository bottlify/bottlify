/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Electron shell that answers a Chrome-style command line and CDP session for
 * tools/lib/browser.mjs: opens the URL argument in a window (hidden under --headless) and,
 * because Electron's CDP has no Target.createTarget, serves a CDP proxy that implements it
 * by opening a window and passes everything else on. A hidden window draws at the display's
 * rate here (rAF and a worker's WebGPU canvas, 60/s over a minute) with the browser's
 * backgrounding off, which the launcher's flags already ask for.
 */

import { app, BrowserWindow } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const hidden = process.env.CHROMIUM_SYM_HIDDEN === '1';
const startUrl = process.argv.slice(1).filter(a=>/^(about|https?|file|data):/.test(a)).pop() ?? 'about:blank';
app.on('window-all-closed', ()=>{});

/** @param {string} url @returns {Promise<string>} the new page's target id */
async function openWindow(url){
    const window = new BrowserWindow({ show: !hidden, width: 1280, height: 720,
        webPreferences: { backgroundThrottling: false } });
    window.loadURL(url).catch(()=>{});
    window.webContents.debugger.attach('1.3');
    const { targetInfo } = await window.webContents.debugger.sendCommand('Target.getTargetInfo');
    window.webContents.debugger.detach();
    return targetInfo.targetId;
}

/** One unmasked text frame. @param {string} text */
function frame(text){
    const body = Buffer.from(text);
    const n = body.length;
    const head = n < 126 ? Buffer.from([0x81, n])
        : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.alloc(10);
    if (n >= 65536)
    {
        head[0] = 0x81;
        head[1] = 127;
        head.writeBigUInt64BE(BigInt(n), 2);
    }
    return Buffer.concat([head, body]);
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** @param {string} realPort Electron's own CDP port */
function proxy(realPort){
    const server = createServer((req, res)=>{
        res.writeHead(404);
        res.end();
    });
    server.on('upgrade', (req, sock)=>{
        const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_GUID}`)
            .digest('base64');
        sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
            + `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        const up = new WebSocket(`ws://127.0.0.1:${realPort}${req.url}`);
        /** @type {string[]} */
        const early = [];
        up.onopen = ()=>early.splice(0).forEach(m=>up.send(m));
        up.onmessage = e=>sock.write(frame(e.data));
        up.onclose = ()=>sock.end();
        const toBrowser = async(/** @type {string} */ text)=>{
            const m = JSON.parse(text);
            if (m.method !== 'Target.createTarget')
            {
                if (up.readyState === 1)
                {
                    up.send(text);
                }
                else
                {
                    early.push(text);
                }
                return;
            }
            /** @type {any} */
            const reply = { id: m.id, sessionId: m.sessionId };
            try
            {
                reply.result = { targetId: await openWindow(m.params?.url ?? 'about:blank') };
            }
            catch (e){
                reply.error = { code: -32000, message: String(e) };
            }
            sock.write(frame(JSON.stringify(reply)));
        };
        let buf = Buffer.alloc(0);
        /** @type {Buffer[]} */
        let parts = [];
        sock.on('data', chunk=>{
            buf = Buffer.concat([buf, chunk]);
            for (;;)
            {
                if (buf.length < 2)
                {
                    return;
                }
                const fin = buf[0] & 0x80;
                const op = buf[0] & 15;
                let len = buf[1] & 127;
                let at = 2;
                if (len === 126)
                {
                    if (buf.length < 4)
                    {
                        return;
                    }
                    len = buf.readUInt16BE(2);
                    at = 4;
                }
                else if (len === 127)
                {
                    if (buf.length < 10)
                    {
                        return;
                    }
                    len = Number(buf.readBigUInt64BE(2));
                    at = 10;
                }
                const key = buf[1] & 0x80 ? buf.subarray(at, at + 4) : null;
                at += key ? 4 : 0;
                if (buf.length < at + len)
                {
                    return;
                }
                const data = Buffer.from(buf.subarray(at, at + len));
                buf = buf.subarray(at + len);
                if (key)
                {
                    for (let i = 0; i < data.length; i++)
                    {
                        data[i] ^= key[i & 3];
                    }
                }
                if (op === 8)
                {
                    up.close();
                    sock.end();
                    return;
                }
                if (op === 9)
                {
                    sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data]));
                    continue;
                }
                if (op === 1 || op === 0)
                {
                    parts.push(data);
                    if (fin)
                    {
                        toBrowser(Buffer.concat(parts).toString());
                        parts = [];
                    }
                }
            }
        });
        sock.on('error', ()=>up.close());
        sock.on('close', ()=>up.close());
    });
    server.listen(0, '127.0.0.1', ()=>{
        const address = server.address();
        const port = typeof address === 'object' ? address?.port : address;
        process.stdout.write(`CHROMIUM_SYM_PROXY ${port}\n`);
    });
}

app.whenReady().then(async()=>{
    openWindow(startUrl);
    const portFile = join(app.getPath('userData'), 'DevToolsActivePort');
    while (!existsSync(portFile))
    {
        await new Promise(r=>setTimeout(r, 50));
    }
    const [port, browserPath] = readFileSync(portFile, 'utf8').split('\n');
    if (port)
    {
        process.stdout.write(`CHROMIUM_SYM_BROWSER ${browserPath}\n`);
        proxy(port);
    }
});
