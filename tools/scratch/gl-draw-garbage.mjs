// node unigar.mjs <tree>: bytes a draw the OpenGL draw path allocates in Chromium, by function
const tree = process.argv[2]; const seconds = 4;
const { launchWithGpu, shutdown } = await import(`${tree}/tools/lib/browser.mjs`); const { CdpEndpoint } = await import(`${tree}/tools/lib/cdp.mjs`); const { serveStatic } = await import(`${tree}/tools/lib/server.mjs`); const { openGatePage } = await import(`${tree}/tools/gates/gate-page.mjs`);
const server = await serveStatic({ sandboxDir: `${tree}/tools/gates`, srcDir: `${tree}/modules/core/src`, coi: true });
const browser = await launchWithGpu({}); const cdp = new CdpEndpoint(browser.browserWs); await cdp.open();
let session = null; const send = cdp.send.bind(cdp); cdp.send = (m, p, s, t)=>{ session = s ?? session; return send(m, p, s, t); };
const evaluate = await openGatePage(cdp, server.port);
function runner(){
    globalThis.go = async()=>{
        const O = '/src/layers/graphics/opengl/';
        const [{ createGlContext }, { createGpuRenderer }, { GL }, { glRun }, { createBackend }, { deviceRooms }, { portOver }, { createFakeDevice }] = await Promise.all([O + 'context.js', O + 'gpu.js', O + 'constants.js', O + 'run.fixture.js', '/src/layers/graphics/webgpu/backend.js', '/src/layers/cache/testing.fixture.js', '/src/layers/memory/pointers.fixture.js', '/src/layers/graphics/webgpu/internal/fake-device.fixture.js'].map(x=>import(x)));
        const fake = createFakeDevice(); const { scratches, holds, texelCache } = deviceRooms();
        const backend = createBackend({ scratches, device: fake.device, queue: fake.queue, presentTo: ()=>{} });
        const renderer = createGpuRenderer({ backend, texelCache, createSampler: d=>({ kind: 'sampler', d }), divergence: d=>console.log(d) });
        const bytes = new Uint8Array(0x20000); const guest = portOver(bytes);
        const gl = createGlContext({ run: glRun, holds, gpu: renderer, memory: { guest }, divergence: d=>console.log(d) });
        gl.attach({ width: 64, height: 64, doubleBuffered: true, depthBits: 24 });
        const f = new Float32Array(bytes.buffer); for (let k = 0; k < 256; k++) f[0x1000 / 4 + k] = Math.sin(k); new Uint16Array(bytes.buffer, 0x3000, 6).set([0, 1, 2, 2, 1, 3]);
        const text = new TextEncoder(); const programs = gl.glGenProgramsARB(2);
        [[GL.VERTEX_PROGRAM_ARB, '!!ARBvp1.0\nPARAM m[4] = { state.matrix.mvp };\nDP4 result.position.x, m[0], vertex.position;\nDP4 result.position.y, m[1], vertex.position;\nDP4 result.position.z, m[2], vertex.position;\nDP4 result.position.w, m[3], vertex.position;\nMOV result.color, vertex.color;\nMOV result.texcoord[0], vertex.texcoord[0];\nEND\n'],
            [GL.FRAGMENT_PROGRAM_ARB, '!!ARBfp1.0\nTEMP a;\nTEX a, fragment.texcoord[0], texture[0], 2D;\nMUL result.color, a, fragment.color;\nEND\n']].forEach(([t, p], k)=>{ gl.glBindProgramARB(t, programs[k]); bytes.set(text.encode(p), 0x8000); gl.glProgramStringARB(t, GL.PROGRAM_FORMAT_ASCII_ARB, p.length, 0x8000); });
        gl.glGenBuffersARB(1); gl.glBindBufferARB(GL.ARRAY_BUFFER, 1); gl.glBufferDataARB(GL.ARRAY_BUFFER, 512, 0x1000, GL.STATIC_DRAW);
        const names = gl.glGenTextures(4); for (const n of names) { gl.glBindTexture(GL.TEXTURE_2D, n); gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR); gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, Uint8Array.of(n, 2, 3, 4)); }
        gl.glEnableClientState(GL.VERTEX_ARRAY); gl.glVertexPointer(3, GL.FLOAT, 32, 0); gl.glEnableClientState(GL.TEXTURE_COORD_ARRAY); gl.glTexCoordPointer(2, GL.FLOAT, 32, 12);
        gl.glEnable(GL.DEPTH_TEST); gl.glAlphaFunc(GL.GREATER, 0.5);
        const matrices = Array.from({ length: 64 }, (_, k)=>Float64Array.from({ length: 16 }, (_x, n)=>(n % 5 === 0 ? 1 + k / 97 : Math.sin(k * 16 + n) / 9)));
        const colours = Array.from({ length: 16 }, (_, k)=>[k / 17, k / 31, 1 - k / 23, 1]);
        const DRAWS = 300; let n = 0;
        globalThis.frame = async()=>{
            gl.glClear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
            for (let d = 0; d < DRAWS; d++) {
                const stage = d % 3; n++;
                gl[stage === 2 ? 'glDisable' : 'glEnable'](GL.VERTEX_PROGRAM_ARB); gl[stage === 2 ? 'glDisable' : 'glEnable'](GL.FRAGMENT_PROGRAM_ARB);
                gl[stage === 2 ? 'glEnable' : 'glDisable'](GL.TEXTURE_2D); gl[d % 5 === 0 ? 'glEnable' : 'glDisable'](GL.ALPHA_TEST);
                gl.glLoadMatrixf(matrices[n % 64]); const c = colours[n % 16]; gl.glColor4f(c[0], c[1], c[2], c[3]);
                gl.glBindTexture(GL.TEXTURE_2D, names[d % 4]); gl.glDrawElements(GL.TRIANGLES, 6, GL.UNSIGNED_SHORT, 0x3000);
            }
            renderer.present(gl); await renderer.settled(); fake.calls.length = 0; return DRAWS;
        };
        globalThis.many = async frames=>{ let draws = 0; const was = renderer.diagnostics(); const t = performance.now(); for (let k = 0; k < frames; k++) draws += await globalThis.frame(); const now = renderer.diagnostics(); return { draws, ms: performance.now() - t, built: now.uniformsBuilt - was.uniformsBuilt, made: now.draws - was.draws, failures: now.failures }; };
        return (await globalThis.many(1500)).ms;
    };
}
try {
    await evaluate(`(${runner})(); null`); console.log('warm', await evaluate('go()'));
    await cdp.send('HeapProfiler.enable', {}, session);
    await cdp.send('HeapProfiler.startSampling', { samplingInterval: 2048, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true }, session);
    const ran = JSON.parse(await evaluate('many(1500).then(JSON.stringify)')); const { profile } = await cdp.send('HeapProfiler.stopSampling', {}, session);
    const sites = new Map(); let total = 0;
    const walk = (node, owner)=>{ const c = node.callFrame; const own = c.url ? `${c.functionName} ${c.url.split('/').at(-1)}:${c.lineNumber + 1}` : owner; const size = node.selfSize; total += size; const at = sites.get(own) ?? { size: 0, by: {} }; at.size += size; if (!c.url && size) at.by[c.functionName] = (at.by[c.functionName] ?? 0) + size; sites.set(own, at); node.children.forEach(x=>walk(x, own)); };
    walk(profile.head, '(root)');
    console.log(JSON.stringify(ran), `\n${(total / ran.draws).toFixed(1)} bytes a draw in all`);
    const at = new Map(); profile.samples?.forEach(()=>{});
    for (const [name, { size, by }] of [...sites].filter(([k])=>!/fixture/.test(k)).sort((a, b)=>b[1].size - a[1].size).slice(0, 16)) console.log(`${(size / ran.draws).toFixed(2).padStart(8)}  ${name}  ${Object.entries(by).map(([k, v])=>`${k} ${(v / ran.draws).toFixed(1)}`).join(', ')}`);
} finally { cdp.close(); await shutdown(browser); await server.close(); }
