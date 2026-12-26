import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const [name, cork, seconds] = process.argv.slice(2);
const S = '/tmp/claude-0/s/767380309069/scratchpad', port = 9200 + Math.floor(Math.random() * 500);
const child = spawn('node', ['tools/run/game.mjs', 'doom3-demo', '--worker', '--graphics-worker', '--coi', '--fake-gpu', '--memory', '512', '--executors', process.env.EX ?? '1',
    '--args', '+set com_skipIntroVideos 1 +set r_fullscreen 0 ' + (process.env.SOUND ?? '+set s_noSound 1') + ' +map game/demo_mc_underground', '--cork-config', cork, '--run-seconds', '900', '--control', String(port)],
{ cwd: `${S}/${process.env.TREE}`, env: { ...process.env, BOTTLIFY_BUNDLES: `${S}/web-tree/bundles` } });
let out = ''; child.stdout.on('data', d=>{ out += d; }); child.stderr.on('data', d=>{ out += d; });
const wait = ms=>new Promise(r=>{ setTimeout(r, ms); });
const ask = async(path, q = {})=>{ try { return await (await fetch(`http://127.0.0.1:${port}/${path}?${new URLSearchParams(q)}`, { signal: AbortSignal.timeout(60000) })).json(); } catch (e) { return { failed: String(e) }; } };
await wait(Number(seconds) * 1000);
const JS = `window.__bottlify__.debug('tables').then(t=>{ const f = (o, k, d)=>{ if (!o || typeof o !== 'object' || d > 7) return null; if (o[k]) return o[k]; for (const n in o) { const r = f(o[n], k, d + 1); if (r) return r; } return null; }; const c = t?.find(l=>l.name === 'cpu'); const every = []; const g = (o, d)=>{ if (!o || typeof o !== 'object' || d > 8) return; if (o.leftInstructions?.probe) every.push(o.leftInstructions); for (const n in o) if (n !== 'leftInstructions') g(o[n], d + 1); }; g(c, 0); return { alive: f(c, 'ownedRows', 0), every, left: f(c, 'leftInstructions', 0), waits: f(c, 'hotWaits', 0), share: f(c, 'translatedShare', 0) }; })`;
const got = await ask('eval', { js: JS }); writeFileSync(`${S}/walk/${name}.why.json`, JSON.stringify(got)); console.log(name, JSON.stringify(got).length);
await ask('stop'); await new Promise(r=>{ child.on('close', r); setTimeout(()=>{ child.kill('SIGKILL'); r(null); }, 90000); });
writeFileSync(`${S}/walk/${name}.out`, out);
