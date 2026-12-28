// Files in the workspace: what can be attached, how a PDF is drawn, keeping an agent's folder as it was, and backups.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Backups, type BackupKind } from '../src/workspace/backup.ts';
import { openDb, openFile } from '../src/workspace/db.ts';
import { unifiedDiff } from '../src/workspace/diff.ts';
import { fileText, pdfPages, readUpload } from '../src/workspace/files.ts';
import { FileKeeper } from '../src/workspace/keeper.ts';
import { createProfile } from '../src/workspace/profiles.ts';
import { Repo, type FileChanges } from '../src/workspace/repo.ts';
import { pdf } from './fixtures/pdf.mjs';
import { memoryLog, tempDir } from './helpers.ts';

const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'pdf-pages.ps1');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

// ---------------------------------------------------------------- what can be attached

test('files are what their bytes say: text of any common encoding, PDFs and pictures; anything else is refused', () => {
  const text = (b: Buffer, locale?: string) => readUpload('a.txt', '', b, locale).data.toString('utf8');
  assert.equal(text(Buffer.from('plain\ttext\r\n中文')), 'plain\ttext\r\n中文');
  assert.equal(text(Buffer.from('\ufeffwith a mark')), 'with a mark');
  assert.equal(text(Buffer.from('\ufeffUTF-16 中文', 'utf16le')), 'UTF-16 中文');
  assert.equal(text(Buffer.from('feff00410042', 'hex')), 'AB');
  assert.equal(text(Buffer.from('a4a4a4e5', 'hex'), 'zh-TW'), '中文', 'Big5 on a Taiwanese PC');
  assert.equal(text(Buffer.from('d6d0cec4', 'hex'), 'zh-CN'), '中文', 'GBK on a Chinese PC');
  assert.equal(text(Buffer.from('caf\xe9', 'latin1'), 'fr-FR'), 'café');
  assert.equal(readUpload('x.csv', 'application/vnd.ms-excel', Buffer.from('a,b')).mime, 'text/plain', 'the name and the type it claims don’t matter');
  assert.equal(readUpload('empty.txt', 'text/plain', Buffer.from('')).data.length, 0);

  assert.deepEqual({ ...readUpload('scan.dat', '', pdf(['Hi'])), data: 0 }, { mime: 'application/pdf', ext: 'pdf', data: 0 });
  assert.equal(readUpload('photo', '', PNG).mime, 'image/png');
  assert.throws(() => readUpload('x.png', 'image/png', Buffer.from('no picture')), /not the image type/);
  assert.throws(() => readUpload('x.heic', 'image/heic', Buffer.from('....ftypheic')), /PNG, JPEG/);
  assert.throws(() => readUpload('letter.docx', '', Buffer.from('504b03040a000000000087', 'hex')), /saved as PDF or text/);
  assert.throws(() => readUpload('a.txt', '', Buffer.from('x'.repeat(400_001))), (e: any) => e.status === 413 && /400,001 characters/.test(e.message));
});

test('a text file can’t end the block it is put in', () => {
  assert.equal(fileText('notes.md', 'before\r\n```js\ncode\n```\n'), 'Attached file “notes.md”:\n\n````\nbefore\n```js\ncode\n```\n````');
  assert.equal(fileText('a.txt', 'x'), 'Attached file “a.txt”:\n\n```\nx\n```');
});

test('a PDF is drawn once, up to a number of pages; a protected or damaged one is explained', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'a.pdf');
  fs.writeFileSync(file, pdf(['One', 'Two', 'Three']));
  const locked = path.join(dir, 'locked.pdf');
  fs.writeFileSync(locked, pdf(['Secret'], 'hunter2'));
  const broken = path.join(dir, 'broken.pdf');
  fs.writeFileSync(broken, '%PDF-1.4\nnothing here');
  const [r] = await Promise.all([
    pdfPages(file, SCRIPT, 2),
    assert.rejects(pdfPages(locked, SCRIPT), /protected with a password/),
    assert.rejects(pdfPages(broken, SCRIPT), /could not be read/),
  ]);
  assert.equal(r.pages, 3);
  assert.equal(r.images.length, 2);
  for (const f of r.images) assert.equal(fs.readFileSync(f).subarray(0, 2).toString('hex'), 'ffd8', 'a JPEG');
  assert.deepEqual(await pdfPages(file, 'not used again', 2), r);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a.pdf', 'a.pdf.pages', 'broken.pdf', 'locked.pdf'], 'nothing half done stays behind');
});

// ---------------------------------------------------------------- the difference between two versions

test('the difference between two versions is one Git accepts, also for new and deleted files', (t) => {
  const dir = tempDir(t);
  const numbers = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
  const changed = [...numbers];
  changed.splice(4, 1, 'five', 'five and a half');
  changed.splice(40, 2);
  changed.push('the end');
  const cases: [string | undefined, string | undefined][] = [
    [numbers.join('\n') + '\n', changed.join('\n') + '\n'],
    [undefined, 'new\nfile\n'],
    ['old\nfile\n', undefined],
    ['a\nb\nc\n', 'c\nb\na\n'],
    ['x\n'.repeat(5), 'x\n'.repeat(3)],
  ];
  for (const [i, [before, after]] of cases.entries()) {
    const file = path.join(dir, `f${i}.txt`);
    if (before !== undefined) fs.writeFileSync(file, before);
    const d = unifiedDiff(`f${i}.txt`, before, after);
    execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '-'], { cwd: dir, input: d });
    assert.equal(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined, after, d);
  }
  assert.equal((unifiedDiff('a', cases[0][0], cases[0][1]).match(/^@@/gm) ?? []).length, 3, 'changes far apart are shown apart');
  assert.match(unifiedDiff('a', 'x\r\n', 'x\n'), /only line endings/);
  const long = (n: number) => Array.from({ length: 4000 }, (_, i) => `${n}-${i}`).join('\n') + '\n';
  const began = Date.now();
  assert.match(unifiedDiff('a', long(1), long(2)), /-1-3999\n\+2-0\n/);
  assert.ok(Date.now() - began < 5000);
});

// ---------------------------------------------------------------- keeping files as they were

function folder(t: { after: (fn: () => void) => void }, git: boolean) {
  const dir = tempDir(t);
  const root = path.join(dir, 'project');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  if (git) execFileSync('git', ['init', '-q'], { cwd: root });
  const at = (p: string) => path.join(root, p);
  const write = (p: string, s: string | Buffer) => (fs.mkdirSync(path.dirname(at(p)), { recursive: true }), fs.writeFileSync(at(p), s));
  const read = (p: string) => (fs.existsSync(at(p)) ? fs.readFileSync(at(p), 'utf8') : undefined);
  write('a.txt', 'one');
  write('src/b.txt', 'two');
  write('src/same.txt', 'two');
  const store = path.join(dir, 'store');
  const keeper = (limits = {}) => new FileKeeper({ dir: store, log: memoryLog(), limits });
  const change = (files: FileChanges['files'], n = 1): FileChanges => ({ id: `c${n}`, conversationId: 'c', messageId: 'm', folder: root, files, createdAt: n });
  return { dir, root, at, write, read, store, keeper, change };
}

for (const git of [false, true]) {
  test(`what changed in ${git ? 'a Git repository' : 'a folder'} can be put back, and that can be undone too`, async (t) => {
    const f = folder(t, git);
    if (git) f.write('.gitignore', 'ignored.txt\n');
    f.write('node_modules/x/index.js', 'made by a tool');
    if (git) f.write('.gitignore', 'ignored.txt\nnode_modules\n');
    f.write('ignored.txt', '1');
    const keeper = f.keeper();
    const before = (await keeper.take(f.root))!;
    assert.equal(before.has('ignored.txt'), !git);
    assert.ok(![...before.keys()].some((p) => p.startsWith('node_modules') || p.startsWith('.git/')));

    f.write('a.txt', 'ONE');
    fs.rmSync(f.at('src/b.txt'));
    f.write('new/deep/c.txt', 'three');
    f.write('node_modules/x/index.js', 'changed');
    const after = (await keeper.take(f.root))!;
    const files = FileKeeper.compare(before, after);
    assert.deepEqual(files.map((x) => [x.p, !!x.b, !!x.a]), [['a.txt', true, true], ['new/deep/c.txt', false, true], ['src/b.txt', true, false]]);

    const plan = await keeper.plan([f.change(files)], after);
    assert.deepEqual(plan.map((p) => `${p.undo} ${p.path} ${p.state}`), ['change a.txt ready', 'delete new/deep/c.txt ready', 'restore src/b.txt ready']);
    // As after a restart: everything needed is on disk.
    const later = f.keeper();
    assert.deepEqual(await later.putBack(f.root, plan), []);
    assert.deepEqual(['a.txt', 'src/b.txt', 'new/deep/c.txt'].map(f.read), ['one', 'two', undefined]);
    assert.ok(!fs.existsSync(f.at('new')), 'the folder that was made for it is gone too');
    assert.equal(f.read('node_modules/x/index.js'), 'changed');

    const undone = (await later.take(f.root))!;
    const again = await later.plan([f.change(FileKeeper.compare(after, undone), 2)], undone);
    assert.deepEqual(await later.putBack(f.root, again), []);
    assert.deepEqual(['a.txt', 'src/b.txt', 'new/deep/c.txt'].map(f.read), ['ONE', undefined, 'three']);
    if (git) assert.equal(execFileSync('git', ['count-objects'], { cwd: f.root, encoding: 'utf8' }).split(' ')[0], '0', 'the project’s own repository is not written to');
  });
}

test('files that changed again since are pointed out, and several replies can be undone together', async (t) => {
  const f = folder(t, false);
  const keeper = f.keeper();
  const s0 = (await keeper.take(f.root))!;
  f.write('a.txt', 'first reply');
  f.write('temp.txt', 'made');
  const s1 = (await keeper.take(f.root))!;
  f.write('a.txt', 'second reply');
  fs.rmSync(f.at('temp.txt'));
  const s2 = (await keeper.take(f.root))!;
  const one = f.change(FileKeeper.compare(s0, s1), 1);
  const two = f.change(FileKeeper.compare(s1, s2), 2);
  const states = async (c: FileChanges[], now = s2) => (await keeper.plan(c, now)).map((p) => `${p.path} ${p.state}`);
  assert.deepEqual(await states([one]), ['a.txt later', 'temp.txt same']);
  assert.deepEqual(await states([one, two]), ['a.txt ready'], 'made and removed again in between: nothing to do');
  f.write('a.txt', 'by hand');
  assert.deepEqual(await states([one, two], (await keeper.take(f.root))!), ['a.txt later']);
  assert.deepEqual(await keeper.putBack(f.root, await keeper.plan([one, two], s2)), []);
  assert.equal(f.read('a.txt'), 'one');
});

test('putting back never leaves the folder, also not through a link, and reports what fails', async (t) => {
  const f = folder(t, false);
  const outside = path.join(f.dir, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'mine');
  fs.symlinkSync(outside, f.at('link'), 'junction');
  const keeper = f.keeper();
  const state = (await keeper.take(f.root))!;
  assert.ok(![...state.keys()].some((p) => p.startsWith('link')), 'links are not followed');
  const id = state.get('a.txt')!;
  f.write('was-a-file/now-in-a-folder.txt', 'x');
  const failed = await keeper.putBack(f.root, [
    { path: '../outside/keep.txt' },
    { path: 'link/keep.txt' },
    { path: 'link/new.txt', before: id },
    { path: path.join(outside, 'new.txt'), before: id },
    { path: 'was-a-file', before: id },
    { path: 'gone.txt', before: 'x'.repeat(43) },
    { path: 'good.txt', before: id },
  ]);
  assert.deepEqual(failed.map((x) => x.path).sort(), ['../outside/keep.txt', 'gone.txt', 'link/keep.txt', 'link/new.txt', path.join(outside, 'new.txt'), 'was-a-file'].sort());
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
  assert.equal(f.read('good.txt'), 'one');
});

test('a folder that is too large is left alone with a reason; a large file in it is not called deleted', async (t) => {
  const f = folder(t, false);
  const many = f.keeper({ files: 2 });
  assert.equal(await many.take(f.root), undefined);
  assert.match(many.problem(f.root)!, /too many files/);
  f.write('big.bin', Buffer.alloc(5000, 1));
  assert.match((await (async () => { const k = f.keeper({ total: 100 }); await k.take(f.root); return k.problem(f.root); })())!, /too much/);
  const keeper = f.keeper({ file: 1000 });
  const before = (await keeper.take(f.root))!;
  assert.equal(keeper.problem(f.root), undefined);
  fs.rmSync(f.at('big.bin'));
  f.write('a.txt', Buffer.alloc(5000, 2));
  assert.deepEqual(FileKeeper.compare(before, (await keeper.take(f.root))!), []);
});

test('copies nothing needs any more are removed, the others stay readable', async (t) => {
  const f = folder(t, false);
  const keeper = f.keeper();
  const versions = [];
  for (let i = 0; i < 8; i++) {
    f.write('a.txt', crypto.randomBytes(3 * 1024 * 1024));
    versions.push((await keeper.take(f.root))!.get('a.txt')!);
  }
  const blobs = path.join(f.store, fs.readdirSync(f.store)[0], 'blobs.bin');
  assert.ok(fs.statSync(blobs).size > 20 * 1024 * 1024);
  await keeper.prune(new Map([[f.root, new Set([versions[2]])]]));
  assert.ok(fs.statSync(blobs).size < 8 * 1024 * 1024, 'the one a change refers to, and the current one');
  for (const k of [keeper, f.keeper()]) {
    assert.equal((await k.content(f.root, versions[2]))!.length, 3 * 1024 * 1024);
    assert.ok(await k.content(f.root, versions[7]));
    assert.equal(await k.content(f.root, versions[0]), undefined);
  }
  assert.equal((await keeper.take(f.root))!.get('src/b.txt'), (await keeper.take(f.root))!.get('src/same.txt'));
  const old = Date.now() / 1000 - 20 * 86400;
  fs.utimesSync(path.join(path.dirname(blobs), 'seen.json'), old, old);
  await f.keeper().prune(new Map([[f.root, new Set([versions[2]])]]));
  assert.ok(fs.existsSync(blobs), 'still referred to');
  await f.keeper().prune(new Map());
  assert.deepEqual(fs.readdirSync(f.store), [], 'not used for weeks');
});

// ---------------------------------------------------------------- backups

function workspace(t: { after: (fn: () => void) => void }, id = 'pc-1') {
  const dir = tempDir(undefined);
  const repo = new Repo(openDb(path.join(dir, 'workspace.db')));
  const profilesDir = path.join(dir, 'profiles');
  const codex = createProfile(repo, profilesDir, { providerId: 'codex', displayName: 'Codex' });
  const work = createProfile(repo, profilesDir, { providerId: 'codex', displayName: 'Work', isolated: true, accountName: 'Work account' });
  const key = createProfile(repo, profilesDir, { providerId: 'openai-api', displayName: 'My key' });
  repo.updateProfile(key.id, { credentialRef: 'the-credential-ref', settings: { ...key.settings, apiEnabled: true } });
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const backups = new Backups({ repo, dir: path.join(dir, 'backups'), dataDir: path.join(dir, 'ws'), profilesDir, log: memoryLog(), version: '9.9.9', host: () => ({ id, name: `Name of ${id}` }), allowed: (d) => fs.existsSync(d) });
  t.after(() => {
    if (repo.db.isOpen) repo.db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const attach = (conversationId: string | undefined, name: string, data: Buffer) => {
    const file = path.join(dir, 'ws', 'attachments', `${crypto.randomUUID()}.${name.split('.').pop()}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return repo.addAttachment({ conversationId, name, mime: name.endsWith('.png') ? 'image/png' : 'text/plain', size: data.length, path: file });
  };
  const say = (conversationId: string, text: string, profileId = codex.id) => {
    repo.addMessage({ conversationId, role: 'user', content: [{ type: 'text', text }], status: 'complete', profileId });
    return repo.addMessage({ conversationId, role: 'assistant', content: [{ type: 'text', text: `Re: ${text}` }], status: 'complete', profileId });
  };
  return { dir, repo, backups, codex, work, key, project, attach, say, texts: (id2: string) => repo.listMessages(id2).map((m) => (m.content[0] as { text: string }).text) };
}

test('a backup holds conversations and files, but no key, sign-in, device or setting, also not in unused pages', async (t) => {
  const w = workspace(t);
  const c = w.repo.createConversation({ title: 'Kept', mode: 'chat', activeProfileId: w.codex.id });
  w.say(c.id, 'hello');
  w.attach(c.id, 'a.txt', Buffer.from('the attached text'));
  w.attach(undefined, 'loose.txt', Buffer.from('never sent'));
  w.repo.setSetting('something', 'a private setting');
  w.repo.audit({ actorName: 'the name of a phone', actorKind: 'phone', action: 'x', outcome: 'ok' });
  const b = await w.backups.create('manual');
  assert.equal(b.conversations, 1);
  assert.equal(b.kind, 'manual');
  assert.ok(Math.abs(b.createdAt - Date.now()) < 5000);
  const raw = fs.readFileSync(w.backups.file(b.name)).toString('latin1');
  assert.ok(raw.includes('the attached text'));
  for (const secret of ['the-credential-ref', 'a private setting', 'the name of a phone', 'never sent', w.dir, w.work.configDir!]) assert.ok(!raw.includes(secret), secret);
  assert.deepEqual(fs.readdirSync(w.backups.dir), [b.name], 'one file, nothing half done');
});

test('restoring what is missing brings deleted conversations back whole and leaves the others alone', async (t) => {
  const w = workspace(t);
  const gone = w.repo.createConversation({ title: 'Deleted later', mode: 'agent', workingDir: w.project, activeProfileId: w.work.id });
  const reply = w.say(gone.id, 'first', w.work.id);
  w.repo.setAside(gone.id, [reply.id], w.say(gone.id, 'second', w.work.id).id);
  w.repo.addPin(gone.id, 'always this');
  const picture = w.attach(gone.id, 'p.png', PNG);
  w.repo.addUsage({ profileId: w.work.id, conversationId: gone.id, billingType: 'subscription', usage: { inputTokens: 7 }, at: 1000 });
  const stays = w.repo.createConversation({ title: 'Stays', mode: 'chat', activeProfileId: w.codex.id });
  w.say(stays.id, 'before');
  const b = await w.backups.create('manual');

  w.repo.deleteConversation(gone.id);
  w.say(stays.id, 'after');
  const p = await w.backups.preview(b.name);
  assert.deepEqual([p.conversations, p.missing, p.onlyHere, p.from, p.files], [2, 1, 0, undefined, 1]);
  assert.deepEqual(await w.backups.restore(b.name, 'add'), { conversations: 1, safety: undefined });
  assert.deepEqual(w.texts(gone.id), ['first', 'second', 'Re: second']);
  const back = w.repo.getConversation(gone.id)!;
  assert.deepEqual([back.title, back.mode, back.workingDir, back.activeProfileId], ['Deleted later', 'agent', w.project, w.work.id]);
  assert.equal(w.repo.listVersions(gone.id, w.repo.listMessages(gone.id)[2].id)[0].messages[0].id, reply.id);
  assert.equal(w.repo.listPins(gone.id)[0].text, 'always this');
  assert.deepEqual(fs.readFileSync(w.repo.getAttachment(picture)!.path), PNG);
  assert.deepEqual(w.texts(stays.id), ['before', 'Re: before', 'after', 'Re: after']);
  assert.equal(w.repo.usageSince(w.work.id, 0).inputTokens, 7, 'usage is not counted twice');
  assert.equal((await w.backups.restore(b.name, 'add')).conversations, 0);
});

test('going back to a backup replaces the conversations, after saving how it was', async (t) => {
  const w = workspace(t);
  const c = w.repo.createConversation({ title: 'Old title', mode: 'chat', activeProfileId: w.codex.id });
  w.say(c.id, 'before');
  const b = await w.backups.create('manual');
  w.repo.updateConversation(c.id, { title: 'New title' });
  w.say(c.id, 'after');
  const extra = w.repo.createConversation({ title: 'Made since', mode: 'chat' });
  const file = w.repo.getAttachment(w.attach(extra.id, 'x.txt', Buffer.from('x')))!.path;
  w.repo.addFileChanges({ conversationId: c.id, messageId: 'm', folder: w.project, files: [{ p: 'a' }] });

  const r = await w.backups.restore(b.name, 'replace');
  assert.equal(r.conversations, 1);
  assert.deepEqual(w.repo.listConversations({}).map((x) => x.title), ['Old title']);
  assert.deepEqual(w.texts(c.id), ['before', 'Re: before']);
  assert.ok(!fs.existsSync(file));
  assert.equal(w.repo.listFileChanges(c.id).length, 1, 'files can still be put back');
  assert.equal(w.repo.getProfile(w.key.id)!.credentialRef, 'the-credential-ref', 'accounts stay as they are');
  await w.backups.restore(r.safety!, 'replace');
  assert.deepEqual(w.repo.listConversations({}).map((x) => x.title).sort(), ['Made since', 'New title']);
});

test('a backup from another computer finds its accounts, or adds them without key and with nothing loosened', async (t) => {
  const a = workspace(t, 'pc-a');
  const c = a.repo.createConversation({ title: 'From A', mode: 'agent', workingDir: a.project, activeProfileId: a.codex.id });
  a.say(c.id, 'x');
  const k = a.repo.createConversation({ title: 'With a key', mode: 'chat', activeProfileId: a.key.id });
  a.say(k.id, 'y', a.key.id);
  const b = await a.backups.create('manual');
  const copy = path.join(a.dir, 'copy');
  fs.copyFileSync(a.backups.file(b.name), copy);
  fs.rmSync(a.project, { recursive: true });

  const w = workspace(t, 'pc-b');
  w.repo.deleteProfile(w.key.id);
  const up = await w.backups.upload(copy);
  assert.deepEqual([up.kind, up.from, up.missing], ['uploaded', 'Name of pc-a', 2]);
  await w.backups.restore(up.name, 'add');
  const back = w.repo.getConversation(c.id)!;
  assert.equal(back.activeProfileId, w.codex.id);
  assert.deepEqual([back.mode, back.workingDir], ['chat', undefined], 'its folder is not on this computer');
  assert.equal(w.repo.listMessages(c.id)[0].profileId, w.codex.id);
  const key = w.repo.getProfile(w.repo.getConversation(k.id)!.activeProfileId)!;
  assert.deepEqual([key.displayName, key.credentialRef, key.settings.apiEnabled], ['My key', undefined, false]);
  assert.equal(w.repo.listProfiles().filter((p) => p.displayName === 'Work').length, 1);
});

test('only real backups are taken: other files, damaged ones, newer ones and ones with something in them are refused', async (t) => {
  const w = workspace(t);
  const c = w.repo.createConversation({ title: 'x', mode: 'chat' });
  w.say(c.id, 'x');
  const good = fs.readFileSync(w.backups.file((await w.backups.create('manual')).name));
  const file = path.join(w.dir, 'up');
  const refused = async (why: RegExp, make: () => void) => {
    make();
    await assert.rejects(w.backups.upload(file), why);
  };
  const tampered = (sql: string) => () => {
    fs.writeFileSync(file, good);
    const db = openFile(file);
    db.exec(sql);
    db.close();
  };
  await refused(/not a backup/, () => fs.writeFileSync(file, 'hello'));
  await refused(/not a backup/, () => {
    fs.rmSync(file);
    const db = openDb(file);
    db.exec('pragma journal_mode = delete');
    db.close();
  });
  await refused(/damaged/, () => {
    const cut = Buffer.from(good);
    cut.fill(0xaa, 8192, good.length - 4096);
    fs.writeFileSync(file, cut);
  });
  await refused(/newer Agent Monitor/, tampered('pragma user_version = 999'));
  await refused(/not a backup/, tampered("create trigger t after insert on pins begin delete from messages; end"));
  await refused(/not a backup/, tampered(`update messages set id = '"><img src=x>' where role = 'user'`));
  await refused(/not a backup/, tampered(`update messages set content = '{"a":1}'`));
  await refused(/not a backup/, tampered(`update messages set role = 'admin'`));
  assert.equal(w.backups.list().length, 1);
  for (const name of ['../workspace.db', '..\\workspace.db', 'agent-monitor-20260101-000000-manual.backup']) assert.throws(() => w.backups.file(name), /no longer there/);
});

test('one automatic backup a day, only after changes, and only the newest ones are kept', async (t) => {
  const w = workspace(t);
  assert.equal(await w.backups.daily(), undefined, 'nothing to save yet');
  const c = w.repo.createConversation({ title: 'x', mode: 'chat' });
  w.say(c.id, '1');
  assert.equal((await w.backups.daily())!.kind, 'auto');
  w.say(c.id, '2');
  const tomorrow = Date.now() + 86_400_000;
  assert.equal(await w.backups.daily(), undefined, 'one today already');
  assert.ok(await w.backups.daily(tomorrow));
  assert.equal(await w.backups.daily(tomorrow + 86_400_000), undefined, 'nothing changed');
  w.repo.setSetting('autoBackup', false);
  w.say(c.id, '3');
  assert.equal(await w.backups.daily(tomorrow + 86_400_000), undefined, 'turned off');
  for (let i = 0; i < 8; i++) await w.backups.create('auto');
  await w.backups.create('manual');
  const kinds = (k: BackupKind) => w.backups.list().filter((b) => b.kind === k).length;
  assert.deepEqual([kinds('auto'), kinds('manual')], [7, 1]);
});

test('a backup made while replies are written is whole: every step of them is in it, or none', async (t) => {
  const w = workspace(t);
  const c = w.repo.createConversation({ title: 'busy', mode: 'chat', source: 'local', activeProfileId: w.codex.id });
  w.repo.tx(() => {
    for (let i = 0; i < 1500; i++) w.say(c.id, 'before '.repeat(600));
  });
  let going = true;
  let pairs = 0;
  const writer = (async () => {
    while (going) {
      w.repo.tx(() => w.say(c.id, `pair ${++pairs}`)); // a question and its answer, together
      assert.throws(() => w.repo.tx(() => {
        w.say(c.id, 'taken back');
        throw new Error('no');
      }), /no/);
      await new Promise((r) => setImmediate(r));
    }
  })();
  const made = await w.backups.create('manual');
  going = false;
  await writer;
  assert.ok(pairs > 0, 'something was written in the meantime');
  const db = openFile(path.join(w.backups.dir, made.name), true);
  const one = (sql: string) => Object.values(db.prepare(sql).get() as object)[0];
  const seen = [
    one('pragma integrity_check'),
    one("select count(*) from messages where content like '%taken back%'"),
    one("select sum(role = 'user') - sum(role = 'assistant') from messages"),
    one('select max(seq) - count(*) from messages'),
  ];
  db.close();
  assert.deepEqual(seen, ['ok', 0, 0, 0], 'sound, nothing that was taken back, no half pair, no gap');
});
