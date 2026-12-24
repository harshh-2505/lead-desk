import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb } from '../server/db.js';
import { runDigest } from '../server/lib/digest.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer, addUser } from './helpers.js';

const enquiry = { name: 'A', email: 'a@mail.example', message: 'Quote' };
const post = (body) => ({ method: 'POST', body });

async function setup(t, clock) {
  const server = await startTestServer({ clock });
  t.after(async () => {
    await server.close();
    server.db.close();
  });
  return server;
}

function insert(db, team = 'sales', owner = null, time = '2025-12-31T18:30:00.000Z') {
  db.prepare(`INSERT INTO leads (name,email,message,team,owner_id,created_at)
              VALUES ('A','a@mail.example','Hi',?,?,?)`).run(team, owner, time);
}

test('1 digest includes both ends of Dec 31 IST even on a UTC host', async (t) => {
  const old = process.env.TZ;
  process.env.TZ = 'UTC';
  t.after(() => {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  });
  const { db } = await setup(t);
  for (const time of ['2025-12-30T18:29:59.999Z', '2025-12-30T18:30:00.000Z',
    '2025-12-31T18:29:59.999Z', '2025-12-31T18:30:00.000Z']) {
    insert(db, 'sales', null, time);
  }
  const result = await runDigest(db, createMailer(db), new Date('2026-01-01T03:30:00Z'));
  assert.equal(result.date, '2025-12-31');
  assert.deepEqual(result.leads.map(l => l.id), [2, 3]);
  assert.match(db.prepare('SELECT body FROM outbox').get().body, /^2 new leads on 2025-12-31:/);
});

test('2 stats read existing rows and roll over without a write at IST midnight', async (t) => {
  let now = new Date('2025-12-31T18:29:59.999Z');
  const { db, request } = await setup(t, () => now);
  insert(db, 'sales', null, now.toISOString());
  const count = async () => (await request('/api/stats')).body.leadsToday;
  assert.equal(await count(), 1);
  now = new Date('2025-12-31T18:30:00Z');
  assert.equal(await count(), 0);
  await request('/api/leads', post(enquiry));
  assert.equal(await count(), 1);
  now = new Date('2026-01-01T18:30:00Z');
  assert.equal(await count(), 0);
});

test('3 list uses two statements including sign-in for 400 leads', async (t) => {
  const { db, request } = await setup(t);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  for (let i = 0; i < 400; i++) insert(db, 'sales', i % 2 ? null : 1);
  db.exec("INSERT INTO notes (lead_id,author_id,body) VALUES (1,1,'a'),(1,1,'b')");
  let calls = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = (...args) => {
    const stmt = prepare(...args);
    for (const method of ['get', 'all']) {
      const execute = stmt[method].bind(stmt);
      stmt[method] = (...params) => {
        calls++;
        return execute(...params);
      };
    }
    return stmt;
  };
  const { body } = await request('/api/leads', { userId: 1 });
  assert.equal(body.length, 400);
  const owned = body.find(l => l.id === 1);
  const free = body.find(l => l.id === 2);
  assert.deepEqual([owned.owner_name, owned.notes_count, free.owner_name, free.notes_count],
    ['User 1', 2, null, 0]);
  assert.equal(calls, 2);
});

test('4 manager sees own team only and member keeps assignment restrictions', async (t) => {
  const { db, request } = await setup(t);
  addUser(db, { id: 1, role: 'manager', team: 'sales' });
  addUser(db, { id: 2, role: 'member', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  insert(db, 'sales', 1);
  insert(db, 'sales', 2);
  insert(db);
  insert(db, 'accounts');
  const ids = async userId => (await request('/api/leads', { userId })).body.map(l => l.id).sort();
  assert.deepEqual(await ids(1), [1, 2, 3]);
  assert.deepEqual(await ids(2), [2, 3]);
  assert.deepEqual(await ids(3), [4]);
});

test('4 direct reads and note writes enforce the same scope', async (t) => {
  const { db, request } = await setup(t);
  addUser(db, { id: 1, role: 'manager', team: 'sales' });
  insert(db, 'accounts');
  insert(db);
  const read = id => request('/api/leads/' + id, { userId: 1 });
  const write = id => request('/api/leads/' + id + '/notes', { userId: 1, ...post({ text: 'Hi' }) });
  assert.equal((await read(1)).status, 404);
  assert.equal((await write(1)).status, 404);
  assert.equal((await write(2)).status, 201);
  assert.equal((await read(2)).body.notes[0].text, 'Hi');
  assert.equal(db.prepare('SELECT count(*) n FROM notes').get().n, 1);
});

test('4 scheduler response does not expose lead records', async (t) => {
  const { db, request } = await setup(t, () => new Date('2026-01-02T03:30:00Z'));
  insert(db, 'accounts');
  assert.deepEqual((await request('/api/internal/digest', post({}))).body,
    { date: '2026-01-01', count: 1 });
});

function legacyDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lead-test-'));
  const db = openDb();
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  const apply = file => {
    copyFileSync(new URL('../server/migrations/' + file, import.meta.url), join(dir, file));
    migrate(db, dir);
  };
  apply('001_init.sql');
  apply('002_notes.sql');
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  return { db, apply };
}

test('5 upgrade through 003 restores missing text and preserves edited content', (t) => {
  const { db, apply } = legacyDb(t);
  insert(db);
  db.exec("INSERT INTO notes (lead_id,author_id,body) VALUES (1,1,'legacy'),(1,1,'old')");
  apply('003_notes_content.sql');
  db.exec("UPDATE notes SET content='edited' WHERE id=2");
  migrate(db);
  assert.deepEqual(db.prepare('SELECT content FROM notes ORDER BY id').all().map(n => n.content),
    ['legacy', 'edited']);
  assert.deepEqual(migrate(db), []);
});

test('6 concurrent taps and subsequent retry share a lead and a single receipt', async (t) => {
  const { db, request } = await setup(t);
  const send = key => request('/api/leads', post({ ...enquiry, submission_id: key }));
  const results = await Promise.all([send('one'), send('one'), send('one')]);
  results.push(await send('one'));
  assert.ok(results.every(r => [200, 201].includes(r.status) && r.body.id === 1));
  assert.equal(db.prepare('SELECT count(*) n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM outbox').get().n, 1);
  for (const key of ['two', undefined, undefined]) assert.equal((await send(key)).status, 201);
  assert.equal(db.prepare('SELECT count(*) n FROM outbox').get().n, 4);
});

test('6 migration preserves duplicate records and their note references', (t) => {
  const { db, apply } = legacyDb(t);
  apply('003_notes_content.sql');
  insert(db);
  insert(db);
  db.exec("UPDATE leads SET submission_id='repeat'");
  db.exec("INSERT INTO notes (lead_id,author_id,body) VALUES (2,1,'keep me')");
  migrate(db);
  assert.deepEqual(db.prepare('SELECT submission_id FROM leads ORDER BY id').all()
    .map(row => row.submission_id), ['repeat', null]);
  assert.equal(db.prepare('SELECT submission_id FROM legacy_submission_ids WHERE lead_id=2').get()
    .submission_id, 'repeat');
  assert.equal(db.prepare('SELECT content FROM notes WHERE lead_id=2').get().content, 'keep me');
  assert.throws(() => db.exec("UPDATE leads SET submission_id='repeat' WHERE id=2"), /UNIQUE/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
