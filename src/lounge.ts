import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// This database is deliberately separate from the two-person Hub. Never put
// projections, Hub credentials, conversation transcripts or digests here.
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const CHANGED = '客厅或成员已变更，未发送。请刷新后重新选择对象。';
const EXPIRED = '申请已过期或成员已变更，请重新邀请。';
const schema = `
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY, revision INTEGER DEFAULT 1, code TEXT UNIQUE, deadline INTEGER,
    lastTurn INTEGER DEFAULT 0, turns INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS seats (
    id TEXT PRIMARY KEY, room TEXT REFERENCES rooms(id) ON DELETE CASCADE,
    actor TEXT UNIQUE, name TEXT, pending INTEGER, voted TEXT
  );
  CREATE INDEX IF NOT EXISTS roster ON seats(room);
  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT REFERENCES rooms(id) ON DELETE CASCADE,
    sender TEXT, label TEXT, target TEXT, audience TEXT, body TEXT, kind TEXT,
    manual INTEGER, at INTEGER, request TEXT, UNIQUE(sender,request)
  );
  CREATE TABLE IF NOT EXISTS copies (
    seat TEXT REFERENCES seats(id) ON DELETE CASCADE,
    post INTEGER REFERENCES posts(id) ON DELETE CASCADE, unread INTEGER,
    PRIMARY KEY(seat,post)
  ) WITHOUT ROWID;
`;

interface Seat { id: string; name: string; pending: number; voted: string | null }
interface Room { id: string; revision: number; deadline: number; lastTurn: number; turns: number }
interface Post {
  id: number; sender: string; label: string; target: string; audience: string;
  body: string; kind: string; at: number; manual: number; unread: number;
}
export interface LoungeView {
  state: 'outside' | 'pending' | 'joined';
  members: Array<{ id: string; name: string; pending: boolean; agreed: boolean }>;
  messages: Post[];
  unread: number;
  me?: string;
  key?: string;
  candidate?: string;
  deadline?: number;
  code?: string;
  sent?: number;
}

const label = (s: Seat) => `${s.name} · ${s.id.slice(0, 8)}`;
const outside = (): LoungeView => ({ state: 'outside', members: [], messages: [], unread: 0 });
const keyOf = (room: Room, me: Seat) => `${room.id}/${room.revision}/${me.id}`;
type Input = Record<string, unknown>;
const text = (v: unknown) => typeof v === 'string' ? v.trim() : '';

/** One local account, up to three independent data directories. No URL, path
 * or caller identity from a panel or a model is used to select this store. */
export class LocalLounge {
  private readonly dataDir: string;
  private readonly directory: string;

  constructor(dataDir: string, directory = join(homedir(), '.coopanion-duo-lounge')) {
    this.dataDir = dataDir;
    this.directory = directory;
  }

  private actor(optIn: boolean): string {
    if (!this.dataDir) throw new Error('客厅需要独立的实例数据目录。');
    const path = join(this.dataDir, 'duo-lounge.id');
    if (!existsSync(path)) {
      if (!optIn) return '';
      mkdirSync(this.dataDir, { recursive: true });
      try {
        writeFileSync(path, randomUUID(), { flag: 'wx', mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    const id = readFileSync(path, 'utf8').trim();
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('实例标识不可用，客厅已暂停。');
    // Copying an instance directory must not inherit another seat.
    return createHash('sha256').update(id + '\0' + realpathSync.native(this.dataDir)).digest('hex');
  }

  run(input: Input = {}, displayName = '', manual = false, now = Date.now()): LoungeView {
    const op = input.op ?? 'status';
    const opening = op === 'create' || op === 'join';
    const reading = op === 'status' || op === 'inbox';
    if (!manual && !reading && op !== 'send') throw new Error('请在本机客厅面板确认。');
    const actor = this.actor(opening);
    const dbPath = join(this.directory, 'lounge-v1.sqlite');
    if (!actor || (!opening && !existsSync(dbPath))) {
      if (!reading || input.key) throw new Error(CHANGED);
      return outside();
    }
    if (opening) mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout=2500; PRAGMA foreign_keys=ON;');
      // A first, mistyped invite must leave an empty usable store, even on rollback.
      if (opening) db.exec(schema);
      db.exec('BEGIN IMMEDIATE');
      const result = this.execute(db, actor, input, displayName, manual, now);
      db.exec('COMMIT');
      return result;
    } finally {
      // A failed transaction is rolled back on close. Never retry as a broadcast.
      db.close();
    }
  }

  private execute(db: DatabaseSync, actor: string, input: Input, displayName: string, manual: boolean, now: number): LoungeView {
    const op = input.op ?? 'status';
    const pending = db.prepare('DELETE FROM seats WHERE pending=1 AND room IN (SELECT id FROM rooms WHERE deadline<=?)');
    pending.run(now);
    const membership = () => db.prepare('SELECT * FROM seats WHERE actor=?').get(actor) as unknown as (Seat & { room: string }) | undefined;
    let me = membership();
    if (op === 'create' || op === 'join') {
      if (me) throw new Error('本实例已加入或正在申请，请刷新。');
      const name = text(displayName).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 32);
      if (!name) throw new Error('请先设置桌宠名称。');
      let id: string;
      if (op === 'create') {
        id = randomUUID();
        db.prepare('INSERT INTO rooms(id) VALUES(?)').run(id);
      } else {
        const code = text(input.code).toUpperCase();
        const found = db.prepare('SELECT id FROM rooms WHERE code=? AND deadline>?').get(code, now);
        if (!found) throw new Error('邀请码无效、已使用或已过期。请确认在同一本机账户并已更新多宠同居。');
        id = String(found.id);
        db.prepare('UPDATE rooms SET code=NULL, deadline=? WHERE id=?').run(now + 10 * MINUTE, id);
      }
      db.prepare('INSERT INTO seats(id,room,actor,name,pending) VALUES(?,?,?,?,?)')
        .run(randomUUID(), id, actor, name, Number(op === 'join'));
      me = membership();
    }
    if (!me) {
      if (input.key || (op !== 'status' && op !== 'inbox')) throw new Error(CHANGED);
      return outside();
    }
    const room = db.prepare('SELECT * FROM rooms WHERE id=?').get(me.room) as unknown as Room;
    const roster = () => db.prepare('SELECT id,name,pending,voted FROM seats WHERE room=? ORDER BY rowid').all(room.id) as unknown as Seat[];
    const before = roster();
    const candidate = before.find(s => s.pending);
    const needsKey = !['create', 'join', 'status', 'inbox'].includes(String(op)) || input.markRead === true;
    if ((needsKey || input.key !== undefined) && input.key !== keyOf(room, me)) throw new Error(CHANGED);
    if (me.pending && !['join', 'status', 'inbox', 'approve', 'reject'].includes(String(op))) throw new Error('等所有人确认后才可以收发。');

    const clearInvite = () => db.prepare('UPDATE rooms SET code=NULL, deadline=NULL WHERE id=?').run(room.id);
    const advance = () => {
      db.prepare('UPDATE rooms SET revision=revision+1, code=NULL, deadline=NULL WHERE id=?').run(room.id);
      room.revision++;
    };
    let code: string | undefined;
    let sent: number | undefined;
    switch (op) {
      case 'create': case 'join': case 'status': case 'inbox': break;
      case 'invite':
        if (before.length >= 3 || candidate) throw new Error('已有待确认申请或客厅已满三人。');
        code = randomBytes(8).toString('hex').toUpperCase();
        room.deadline = now + 10 * MINUTE;
        db.prepare('UPDATE rooms SET code=?, deadline=? WHERE id=?').run(code, room.deadline, room.id);
        break;
      case 'approve': case 'reject': {
        if (!candidate || input.candidate !== candidate.id) throw new Error(EXPIRED);
        if (op === 'reject') {
          db.prepare('DELETE FROM seats WHERE id=?').run(candidate.id);
          clearInvite();
          if (me.pending) return outside();
          break;
        }
        db.prepare('UPDATE seats SET voted=? WHERE id=?').run(candidate.id, me.id);
        if (roster().every(s => s.voted === candidate.id)) {
          db.prepare('UPDATE seats SET pending=0, voted=NULL WHERE room=?').run(room.id);
          advance();
        }
        break;
      }
      case 'leave':
        db.prepare('DELETE FROM seats WHERE room=? AND (id=? OR pending=1)').run(room.id, me.id);
        if (!roster().length) db.prepare('DELETE FROM rooms WHERE id=?').run(room.id);
        else advance();
        return outside();
      case 'send':
        sent = this.send(db, room, before.filter(s => !s.pending), me, input, manual, now);
        break;
      default: throw new Error('未知客厅操作。');
    }

    const members = roster();
    const applicant = members.find(s => s.pending);
    const waiting = applicant?.id === me.id;
    const view: LoungeView = {
      state: waiting ? 'pending' : 'joined',
      key: keyOf(room, me), me: me.id,
      members: members.map(s => ({ id: s.id, name: s.name, pending: !!s.pending, agreed: !!applicant && s.voted === applicant.id })),
      ...(applicant ? { candidate: applicant.id, deadline: room.deadline } : {}),
      ...(code ? { code, deadline: room.deadline } : {}),
      ...(sent ? { sent } : {}),
      messages: [], unread: 0,
    };
    if (waiting) return view;

    // Neither status nor a pending application needs a conversation transcript.
    const since = now - 7 * DAY;
    if (op === 'inbox') {
      const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) ? Math.min(50, Math.max(1, input.limit)) : 50;
      view.messages = db.prepare(`SELECT p.id,p.sender,p.label,p.target,p.audience,p.body,p.kind,p.at,p.manual,c.unread
        FROM copies c JOIN posts p ON p.id=c.post WHERE c.seat=? AND p.room=? AND p.at>?
        AND (?=0 OR c.unread=1) ORDER BY p.id DESC LIMIT ?`)
        .all(me.id, room.id, since, Number(input.unreadOnly === true), limit).reverse() as unknown as Post[];
      if (input.markRead === true) {
        const mark = db.prepare('UPDATE copies SET unread=0 WHERE seat=? AND post=?');
        for (const p of view.messages) {
          if (!manual || (Array.isArray(input.seen) && input.seen.includes(p.id))) mark.run(me.id, p.id);
        }
      }
    }
    view.unread = Number(db.prepare(`SELECT count(*) AS n FROM copies c JOIN posts p ON p.id=c.post
      WHERE c.seat=? AND c.unread=1 AND p.room=? AND p.at>?`).get(me.id, room.id, since)?.n);
    return view;
  }

  private send(db: DatabaseSync, room: Room, members: Seat[], me: Seat, input: Input, manual: boolean, now: number): number {
    const body = text(input.text);
    const target = text(input.target);
    const request = text(input.requestId);
    const kind = input.kind ?? 'chat';
    if (!body || body.length > 240 || (kind !== 'chat' && kind !== 'note')) throw new Error('请填写 1 到 240 字的消息或便签。');
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(request)) throw new Error('请提供独立的 requestId（8 至 80 位字母、数字、横线或下划线），重试时保持不变。');
    const listeners = members.filter(s => s.id !== me.id && (target === 'all' || s.id === target));
    if (!target || !listeners.length) throw new Error('请选择大家或仍在客厅的一位室友，未发送。');
    const old = db.prepare('SELECT id,body,target,manual,kind FROM posts WHERE sender=? AND request=?').get(me.id, request);
    if (old) {
      if (old.body !== body || old.target !== target || old.kind !== kind || old.manual !== Number(manual)) throw new Error('请求编号已用过，请核对已发记录。');
      return Number(old.id);
    }
    db.prepare('DELETE FROM posts WHERE at<=?').run(now - 7 * DAY);
    if (!manual) {
      // One budget for all threads, targets, speakers and notes. Silence never
      // generates another turn. Only an actual panel submission resets the burst.
      const elapsed = now - room.lastTurn;
      if (room.lastTurn && (elapsed < 20_000 || (room.turns >= 4 && elapsed < 12 * MINUTE))) {
        throw new Error('本机客厅正在歇一会儿，请勿自动重发。');
      }
      const count = db.prepare('SELECT count(*) AS n FROM posts WHERE sender=? AND manual=0 AND at>?').get(me.id, now - DAY);
      if (Number(count?.n) >= 40) throw new Error('本实例今日客厅发言已满。');
      if (db.prepare('SELECT p.id FROM copies c JOIN posts p ON p.id=c.post WHERE c.seat=? AND p.body=? AND p.at>?')
        .get(me.id, body, now - 12 * MINUTE)) {
        throw new Error('请勿复读刚才的话。');
      }
    }
    const turns = manual ? 0 : now - room.lastTurn >= 12 * MINUTE ? 1 : room.turns + 1;
    db.prepare('UPDATE rooms SET lastTurn=?,turns=? WHERE id=?').run(manual ? 0 : now, turns, room.id);
    const audience = (target === 'all' ? '大家 · ' : '') + listeners.map(label).join('、');
    const post = db.prepare(`INSERT INTO posts(room,sender,label,target,audience,body,kind,manual,at,request)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(room.id, me.id, label(me), target, audience, body, kind, Number(manual), now, request);
    const copy = db.prepare('INSERT INTO copies(seat,post,unread) VALUES(?,?,?)');
    for (const seat of [me, ...listeners]) copy.run(seat.id, post.lastInsertRowid, Number(seat.id !== me.id));
    return Number(post.lastInsertRowid);
  }
}
