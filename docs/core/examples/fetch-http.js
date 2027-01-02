/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An example of what `win32.http` names: a module that answers WinINet's and WinHTTP's requests
 * with the browser's `fetch`, in the worker the engine or a child process runs in.
 *
 *     createApp({ win32: { http: { module: new URL('/fetch-http.js', location.href).href,
 *         proxy: '/program-http' } } })
 *
 * A page's `fetch` is not a program's. It reaches another origin only where that server allows it
 * (CORS), which few a launcher asks do; it drops what a program sends as `Cookie`, `Host` or
 * `Referer`; and a redirect it is told not to follow it hides, its status and where it leads. So
 * without `proxy` it goes straight to the server and follows redirects by itself, the program none
 * the wiser; with it each request goes to an address of the page's own origin, which makes it and
 * says what came back, redirects and cookies with it.
 *
 * The proxy's side: a POST whose `X-Program-Request` is JSON of `{ method, url, headers }` percent
 * encoded, its body the program's. Its answer is 200 with `X-Program-Response`, `{ status,
 * statusText, headers }` the same way, and the body. Anything else is a request that failed. Let it
 * ask only the servers your programs need: one that asks any is open to everyone.
 */

const REQUEST = 'X-Program-Request';
const RESPONSE = 'X-Program-Response';

/** @param {{ proxy?: string }} settings  what the page gave beside the module's address */
export function createHttp({ proxy } = {}){
    return async({ method, url, headers, body })=>{
        // Lent in shared memory until this is settled. Chrome's fetch takes that; the standard does
        // not promise it.
        const sent = body ? Uint8Array.from(body) : undefined;
        if (proxy)
        {
            const answer = await fetch(new URL(proxy, self.location.origin), { method: 'POST',
                body: sent, headers: { 'Content-Type': 'application/octet-stream',
                    [REQUEST]: encodeURIComponent(JSON.stringify({ method, url, headers })) } });
            const said = answer.headers.get(RESPONSE);
            if (!answer.ok || said === null)
            {
                throw new Error(`the proxy did not ask ${url}: ${answer.status}`);
            }
            return { ...JSON.parse(decodeURIComponent(said)),
                body: new Uint8Array(await answer.arrayBuffer()) };
        }
        const answer = await fetch(url, { method, headers, body: sent, redirect: 'follow',
            credentials: 'omit' });
        return { status: answer.status, statusText: answer.statusText,
            headers: Object.fromEntries(answer.headers),
            body: new Uint8Array(await answer.arrayBuffer()) };
    };
}
