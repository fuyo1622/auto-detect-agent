// Checks the dev copy (npm run dev, dry run) from the phone side: pair, list folders, start sessions,
// and the limits a phone has (listed folders and listed models only). Unpairs at the end.
//   npm run dev   (in another terminal), then: node test/e2e/phone-launch-dev.mjs
const PC = 'http://127.0.0.1:17421';
const PHONE = 'http://127.0.0.1:17420';
const H = { 'X-Agent-Client': 'e2e', 'Content-Type': 'application/json' };
const j = async (url, opts = {}) => {
  const r = await fetch(url, { ...opts, headers: { ...H, ...(opts.headers || {}) }, body: opts.body && JSON.stringify(opts.body) });
  return { status: r.status, json: await r.json().catch(() => undefined) };
};
let failed = 0;
const check = (ok, what) => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
};
const { json: code } = await j(`${PC}/api/admin/pairing`, { method: 'POST' });
const { json: pair } = await j(`${PHONE}/api/pair`, { method: 'POST', body: { code: code.code, name: 'Dev check phone' } });
const auth = { Authorization: `Bearer ${pair.token}` };
try {
  const st = await j(`${PHONE}/api/state`, { headers: auth });
  check(st.json.agents.length >= 1 && st.json.agents.every((a) => !a.pending), `phone sees the agents: ${st.json.agents.map((a) => a.name).join(', ')}`);
  const folders = (await j(`${PHONE}/api/folders`, { headers: auth })).json;
  check(folders.length > 0, `phone gets the folder list (${folders.length})`);
  const agy = st.json.agents.find((a) => a.id === 'antigravity');
  const ok = await j(`${PHONE}/api/launch`, { method: 'POST', headers: auth, body: { agent: 'antigravity', cwd: folders[0].path, model: agy.models[0].id } });
  check(ok.json.ok && /^Dry run/.test(ok.json.message), `listed folder + listed model: ${ok.json.message}`);
  const outside = await j(`${PHONE}/api/launch`, { method: 'POST', headers: auth, body: { agent: 'antigravity', cwd: 'C:\\Windows' } });
  check(!outside.json.ok, `folder not in the list is refused: ${outside.json.message}`);
  const odd = await j(`${PHONE}/api/launch`, { method: 'POST', headers: auth, body: { agent: 'antigravity', cwd: folders[0].path, model: 'made-up-model' } });
  check(!odd.json.ok, `model not in the list is refused: ${odd.json.message}`);
  const flag = await j(`${PHONE}/api/launch`, { method: 'POST', headers: auth, body: { agent: 'claude', cwd: folders[0].path, model: '--dangerously-skip-permissions' } });
  check(!flag.json.ok, `a flag as model is refused: ${flag.json.message}`);
} finally {
  const r = await j(`${PHONE}/api/device/unpair`, { method: 'POST', headers: auth, body: {} });
  check(r.status === 200, 'unpaired');
}
process.exitCode = failed ? 1 : 0;
