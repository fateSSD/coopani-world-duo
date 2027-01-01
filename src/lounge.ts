import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clipUtf16 } from './protocol.ts';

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

interface Seat {
  id: string; name: string; pending: number; voted: string | null;
  listenAfter: number | null; listenRevision: number | null;
}
interface Room { id: string; revision: number; deadline: number; lastTurn: number; turns: number }
const listening = (seat: Seat, room: Room) => !seat.pending && Number.isSafeInteger(room.revision) && room.revision > 0 &&
  seat.listenRevision === room.revision &&
  seat.listenAfter !== null && seat.listenAfter >= 0 && Number.isSafeInteger(seat.listenAfter);

// 0 = mail, 1 = legacy pending, 2 = confirmed. Use a distinct pending
// value for revision-bound work. A downgraded 0.5.1 receiver can still
// read its inbox but its live=1 query cannot bypass the new delivery gate.
const PENDING = 3;

// A room revision can be advanced by an older client. A fresh key alone
// never authorizes a previous post, even if exactly the same seats remain.
const authorized = `p.kind='chat' AND p.manual=0 AND p.sender<>p.target AND EXISTS (
  SELECT 1 FROM rooms r
  JOIN seats s ON s.room=r.id AND s.id=p.sender AND s.pending=0
  JOIN seats t ON t.room=r.id AND t.id=p.target AND t.pending=0
  WHERE r.id=p.room AND typeof(r.revision)='integer' AND r.revision>0 AND r.revision=p.revision
    AND s.listenRevision=r.revision AND t.listenRevision=r.revision
    AND typeof(s.listenAfter)='integer' AND typeof(t.listenAfter)='integer'
    AND s.listenAfter>=0 AND s.listenAfter<p.id AND t.listenAfter>=0 AND t.listenAfter<p.id)`;

// Only a positive receipt confirms session entry. Older direct messages have
// no handoff marker, so an empty queue cannot prove that they stayed in mail.
const delivery = `CASE
  WHEN p.handoff='delivered' OR dest.live=2 THEN '已进入会话'
  WHEN p.handoff IS NOT NULL THEN '交付回执不明'
  WHEN p.revision IS NULL AND p.manual=0 AND p.target<>'all' AND p.kind='chat' THEN '旧版留言，交付回执不明'
  WHEN dest.live=${PENDING} THEN '等待核对'
  ELSE '仅作留言' END`;
export interface Post {
  id: number; sender: string; label: string; target: string; audience: string;
  body: string; kind: string; at: number; manual: number; unread: number;
  live: number;
  replyable?: number;
  delivery?: string;
  handed?: number;
}
export const CHAT_FRESH_MS = 10 * MINUTE;
export const loungeReply = (key: string, p: Post) => ({
  scope: 'lounge', loungeKey: key, audience: p.sender, replyTo: 'lounge:' + p.id, requestId: 'answer_' + p.id,
});
export interface LoungeView {
  state: 'outside' | 'pending' | 'joined';
  members: Array<{ id: string; name: string; pending: boolean; agreed: boolean; listening: boolean }>;
  messages: Post[];
  unread: number;
  me?: string;
  key?: string;
  candidate?: string;
  deadline?: number;
  code?: string;
  sent?: number;
  delivery?: string;
  listening?: boolean;
  availableAt?: number;
  turns?: number;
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
    const internal = op === 'pick' || op === 'received' || op === 'handoff';
    const reading = op === 'status' || op === 'inbox' || internal;
    if (manual && internal) throw new Error('此操作仅用于会话投递。');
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
      // The old database can be reopened by either version. Old posts never opt in.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('seats') WHERE name='listenAfter'").get()) {
        db.exec('ALTER TABLE seats ADD COLUMN listenAfter INTEGER; ALTER TABLE copies ADD COLUMN live INTEGER NOT NULL DEFAULT 0;');
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('posts') WHERE name='revision'").get()) {
        db.exec(`ALTER TABLE seats ADD COLUMN listenRevision INTEGER;
          ALTER TABLE posts ADD COLUMN revision INTEGER;
          UPDATE seats SET listenAfter=NULL;
          UPDATE copies SET live=0 WHERE live=1;
          CREATE TRIGGER lounge_roster_change AFTER UPDATE OF revision ON rooms
            WHEN NEW.revision IS NOT OLD.revision BEGIN
              UPDATE seats SET listenAfter=NULL,listenRevision=NULL WHERE room=NEW.id;
              UPDATE copies SET live=0 WHERE live IN (1,${PENDING}) AND post IN (SELECT id FROM posts WHERE room=NEW.id);
            END;
          CREATE TRIGGER lounge_interrupt AFTER UPDATE OF turns ON rooms
            WHEN NEW.turns=0 OR NEW.turns>=4 BEGIN
              UPDATE copies SET live=0 WHERE live IN (1,${PENDING}) AND post IN (SELECT id FROM posts WHERE room=NEW.id);
            END;
          CREATE TRIGGER lounge_old_opt_out AFTER UPDATE OF listenAfter ON seats
            WHEN NEW.listenAfter IS NULL AND NEW.listenRevision IS NOT NULL BEGIN
              UPDATE seats SET listenRevision=NULL WHERE id=NEW.id;
            END;`);
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('posts') WHERE name='handoff'").get()) {
        db.exec(`ALTER TABLE posts ADD COLUMN handoff TEXT;
          UPDATE posts SET handoff='delivered' WHERE id IN (SELECT post FROM copies WHERE live=2);`);
      }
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
      const name = clipUtf16(text(displayName).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ''), 32);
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
      if (input.key || (op !== 'status' && op !== 'inbox' && op !== 'pick')) throw new Error(CHANGED);
      return outside();
    }
    const room = db.prepare('SELECT * FROM rooms WHERE id=?').get(me.room) as unknown as Room;
    const roster = () => db.prepare('SELECT id,name,pending,voted,listenAfter,listenRevision FROM seats WHERE room=? ORDER BY rowid').all(room.id) as unknown as Seat[];
    const before = roster();
    const candidate = before.find(s => s.pending);
    const needsKey = !['create', 'join', 'status', 'inbox', 'pick'].includes(String(op)) || input.markRead === true;
    if ((needsKey || input.key !== undefined) && input.key !== keyOf(room, me)) throw new Error(CHANGED);
    if (me.pending && !['join', 'status', 'inbox', 'pick', 'approve', 'reject'].includes(String(op))) throw new Error('等所有人确认后才可以收发。');

    const clearInvite = () => db.prepare('UPDATE rooms SET code=NULL, deadline=NULL WHERE id=?').run(room.id);
    const advance = () => {
      db.prepare('UPDATE rooms SET revision=revision+1, code=NULL, deadline=NULL WHERE id=?').run(room.id);
      room.revision++;
    };
    // Downgrade unversioned legacy work to mail. Never alter a confirmed receipt.
    db.prepare(`UPDATE copies SET live=0 WHERE live IN (1,${PENDING}) AND EXISTS
      (SELECT 1 FROM posts p WHERE p.id=copies.post AND p.room=? AND (copies.live=1 OR p.at<=? OR NOT (${authorized})))`)
      .run(room.id, now-CHAT_FRESH_MS);
    let code: string | undefined;
    let sent: number | undefined;
    switch (op) {
      case 'create': case 'join': case 'status': case 'inbox': case 'pick': break;
      case 'listen':
        if (typeof input.enabled !== 'boolean') throw new Error('请选择开启或关闭定向对聊。');
        if (!input.enabled || !listening(me,room)) {
          db.prepare(`UPDATE seats SET listenRevision=?, listenAfter=CASE WHEN ? THEN (SELECT coalesce(max(id),0) FROM posts) END WHERE id=?`)
            .run(input.enabled ? room.revision : null, Number(input.enabled), me.id);
          if (!input.enabled) db.prepare(`UPDATE copies SET live=0 WHERE live IN (1,${PENDING}) AND post IN
            (SELECT id FROM posts WHERE room=? AND (sender=? OR target=?))`).run(room.id, me.id, me.id);
        }
        break;
      case 'handoff': case 'received': {
        if (typeof input.id !== 'number') throw new Error(CHANGED);
        const pending = db.prepare(`SELECT p.handoff FROM posts p JOIN copies c ON c.post=p.id AND c.seat=p.target
          WHERE p.id=? AND p.room=? AND p.target=? AND c.live=${PENDING} AND p.at>? AND p.at<=? AND ${authorized}`)
          .get(input.id, room.id, me.id, now-CHAT_FRESH_MS, now);
        if (op === 'handoff') {
          if (!pending || pending.handoff !== null || typeof input.attempt !== 'string' || !input.attempt ||
              now-room.lastTurn < 20_000 || room.turns >= Math.min(4, Number(input.turnLimit ?? 4))) throw new Error(CHANGED);
          db.prepare('UPDATE posts SET handoff=? WHERE id=?').run(input.attempt,input.id);
        } else if (pending && input.held && pending.handoff === null) {
          db.prepare('UPDATE copies SET live=0 WHERE seat=? AND post=?').run(me.id,input.id);
        } else if (pending && typeof input.attempt === 'string' && pending.handoff === input.attempt) {
          db.prepare('UPDATE posts SET handoff=? WHERE id=?').run(input.discarded ? null : 'delivered',input.id);
          if (!input.discarded) db.prepare('UPDATE copies SET live=2 WHERE seat=? AND post=?').run(me.id,input.id);
        }
        break;
      }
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
      members: members.map(s => ({ id: s.id, name: s.name, pending: !!s.pending, agreed: !!applicant && s.voted === applicant.id, listening: listening(s,room) })),
      ...(applicant ? { candidate: applicant.id, deadline: room.deadline } : {}),
      ...(code ? { code, deadline: room.deadline } : {}),
      ...(sent ? { sent } : {}),
      messages: [], unread: 0,
    };
    if (waiting) return view;
    view.listening = view.members.some(s => s.id === me.id && s.listening);
    view.turns = now - room.lastTurn >= 12 * MINUTE ? 0 : room.turns;
    view.availableAt = room.lastTurn + (room.turns >= 4 ? 12 * MINUTE : 20_000);
    if (sent) view.delivery = String(db.prepare(`SELECT ${delivery} AS state FROM posts p
      LEFT JOIN copies dest ON dest.post=p.id AND dest.seat=p.target WHERE p.id=?`).get(sent)?.state);
    if (op === 'pick') {
      // A panel read is independent of the model receipt. Revalidate both grants,
      // the exact audience and the current roster again at deferred render time.
      view.messages = db.prepare(`SELECT p.id,p.sender,p.label,p.target,p.audience,p.body,p.kind,p.at,p.manual,
        p.handoff IS NOT NULL AS handed,c.unread,1 AS live FROM copies c JOIN posts p ON c.post=p.id
        WHERE p.room=? AND c.seat=? AND p.target=c.seat AND c.live=${PENDING} AND ${authorized}
        AND p.at>? AND p.at<=? ORDER BY p.id`)
        .all(room.id, me.id, now-CHAT_FRESH_MS, now) as unknown as Post[];
    }

    // Neither status nor a pending application needs a conversation transcript.
    const since = now - 7 * DAY;
    if (op === 'inbox') {
      const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) ? Math.min(50, Math.max(1, input.limit)) : 50;
      view.messages = db.prepare(`SELECT p.id,p.sender,p.label,p.target,p.audience,p.body,p.kind,p.at,p.manual,c.unread,
        CASE WHEN dest.live=${PENDING} THEN 1 ELSE dest.live END AS live, ${delivery} AS delivery,
        (c.live=2 AND p.target=c.seat AND p.at>? AND p.at<=? AND ${authorized}
          AND NOT EXISTS (SELECT 1 FROM posts WHERE room=p.room AND id>p.id AND
            (manual=1 OR (sender=c.seat AND request='answer_'||p.id)))) AS replyable
        FROM copies c JOIN posts p ON p.id=c.post LEFT JOIN copies dest ON dest.post=p.id AND dest.seat=p.target
        WHERE c.seat=? AND p.room=? AND p.at>?
        AND (?=0 OR c.unread=1) ORDER BY p.id DESC LIMIT ?`)
        .all(now-CHAT_FRESH_MS, now, me.id, room.id, since, Number(input.unreadOnly === true), limit).reverse() as unknown as Post[];
      if (input.markRead === true) {
        const mark = db.prepare('UPDATE copies SET unread=0 WHERE seat=? AND post=?');
        for (const p of view.messages) {
          if (!manual || (Array.isArray(input.seen) && input.seen.includes(p.id))) mark.run(me.id, p.id);
        }
      }
    }
    view.unread = Number(db.prepare(`SELECT count(*) AS n FROM copies c JOIN posts p ON p.id=c.post
      WHERE c.seat=? AND c.unread=1 AND p.room=? AND p.at>? AND (?=0 OR c.live=0)`).get(me.id, room.id, since, Number(op === 'pick'))?.n);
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
    const reply = typeof input.replyTo === 'string' && /^lounge:[1-9]\d*$/.test(input.replyTo) ? Number(input.replyTo.slice(7)) : 0;
    if (input.replyTo !== undefined && (!Number.isSafeInteger(reply) || !reply || manual || target === 'all' || kind !== 'chat' || request !== 'answer_' + reply)) throw new Error(CHANGED);
    if (!reply && request.startsWith('answer_')) throw new Error('接话编号必须带原消息 replyTo。');
    const old = db.prepare('SELECT id,body,target,manual,kind FROM posts WHERE sender=? AND request=?').get(me.id, request);
    if (old) {
      if (old.body !== body || old.target !== target || old.kind !== kind || old.manual !== Number(manual)) throw new Error('请求编号已用过，请核对已发记录。');
      return Number(old.id);
    }
    db.prepare('DELETE FROM posts WHERE at<=?').run(now - 7 * DAY);
    if (reply && (!input.canWake || !db.prepare(`SELECT 1 FROM copies c JOIN posts p ON p.id=c.post
        WHERE c.post=? AND c.seat=? AND c.live=2 AND p.room=? AND p.sender=? AND p.target=c.seat AND p.at>?
        AND p.at<=? AND ${authorized} AND NOT EXISTS (SELECT 1 FROM posts WHERE room=p.room AND id>p.id AND manual=1)`)
        .get(reply, me.id, room.id, target, now-CHAT_FRESH_MS, now))) {
      throw new Error('这条客厅接话已失效，未发送。请核对当前席位和对聊授权。');
    }
    if (!manual) {
      // One budget for all threads, targets, speakers and notes. Silence never
      // generates another turn. Only an actual panel submission resets the burst.
      const elapsed = now - room.lastTurn;
      if (room.lastTurn && (elapsed < 20_000 || (room.turns >= 4 && elapsed < 12 * MINUTE))) {
        const wait = (room.turns >= 4 ? 12 * MINUTE : 20_000) - elapsed;
        throw new Error('本机客厅正在歇一会儿，约 ' + Math.ceil(wait/1000) + ' 秒后恢复，请勿自动重发。');
      }
      const count = db.prepare('SELECT count(*) AS n,min(at) AS first FROM posts WHERE sender=? AND manual=0 AND at>?').get(me.id, now - DAY);
      if (Number(count?.n) >= 40) throw new Error('本实例近 24 小时客厅发言已满，约 ' + Math.ceil((Number(count?.first)+DAY-now)/1000) + ' 秒后恢复。');
      if (db.prepare('SELECT p.id FROM copies c JOIN posts p ON p.id=c.post WHERE c.seat=? AND p.body=? AND p.at>?')
        .get(me.id, body, now - 12 * MINUTE)) {
        throw new Error('请勿复读刚才的话。');
      }
    }
    const turns = manual ? 0 : now - room.lastTurn >= 12 * MINUTE ? 1 : room.turns + 1;
    room.turns = turns;
    room.lastTurn = manual ? 0 : now;
    // All writers, including 0.5.0 panels, reset turns on manual input.
    // The shared trigger cancels earlier pending work in this transaction.
    db.prepare('UPDATE rooms SET lastTurn=?,turns=? WHERE id=?').run(manual ? 0 : now, turns, room.id);
    const audience = (target === 'all' ? '大家 · ' : '') + listeners.map(label).join('、');
    const post = db.prepare(`INSERT INTO posts(room,revision,sender,label,target,audience,body,kind,manual,at,request)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(room.id, room.revision, me.id, label(me), target, audience, body, kind, Number(manual), now, request);
    const live = !manual && input.canWake === true && target !== 'all' && kind === 'chat' && turns < Math.min(4, Number(input.turnLimit ?? 4)) &&
      listening(me,room) && listening(listeners[0],room);
    const copy = db.prepare('INSERT INTO copies(seat,post,unread,live) VALUES(?,?,?,?)');
    for (const seat of [me, ...listeners]) copy.run(seat.id, post.lastInsertRowid, Number(seat.id !== me.id), live && seat.id === target ? PENDING : 0);
    return Number(post.lastInsertRowid);
  }
}
