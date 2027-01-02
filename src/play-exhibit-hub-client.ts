/**
 * 「一起玩」Batch 1 · 12 同屋小展览（room_exhibit）Hub HTTP 薄适配层。
 *
 * 对接 llfe @ fcf7c27：
 * - POST /v1/play/activities（kind: 'room_exhibit', visibility: 'private'）
 * - GET  /v1/play/activities?kind=room_exhibit
 * - GET  /v1/play/activities/:id
 * - POST /v1/play/activities/:id/action（强制校号 consent_display，禁旧 approve_display）
 * - POST /v1/play/activities/:id/withdraw
 *
 * 复用 src/play-room-exhibit.ts 的常量、错误类与零副作用契约；不读写租约表、账本或归属。
 */

import { randomUUID } from 'node:crypto';
import { normCloudHubUrl } from './config.ts';
import {
  ROOM_EXHIBIT_KIND,
  ROOM_EXHIBIT_PUBLIC_ROOMS,
  ROOM_EXHIBIT_VISIBILITY_DEFAULT,
  RoomExhibitError,
  type RoomExhibitEffects,
  type RoomExhibitGuestView,
} from './play-room-exhibit.ts';
import type { SharedPublicRoom } from './shared-lease.ts';

export const PLAY_EXHIBIT_ACTIONS = [
  'propose_theme',
  'select_theme',
  'pick_item',
  'write_tag',
  'generate_preview',
  'consent_display',
  'withdraw_item',
  'revoke_display',
  'set_share',
  'approve_share_guests',
] as const;

export type PlayExhibitAction = (typeof PLAY_EXHIBIT_ACTIONS)[number];

export const PLAY_EXHIBIT_TERMINAL_STATUSES = new Set([
  'withdrawn',
  'cancelled',
  'declined',
  'expired',
  'completed',
]);

export const PLAY_EXHIBIT_ERROR_CODE_ALIASES: Readonly<Record<string, string>> = {
  GUEST_READ_ONLY: 'EXHIBIT_READ_ONLY',
  CANNOT_CONSENT_FOR_OTHER: 'OWNER_CONSENT_REQUIRED',
  EXHIBIT_NOT_FOUND: 'ACTIVITY_NOT_FOUND',
};

export function canonicalExhibitErrorCode(code: string): string {
  return PLAY_EXHIBIT_ERROR_CODE_ALIASES[code] || code;
}

export const PLAY_EXHIBIT_ERROR_ZH: Readonly<Record<string, string>> = {
  OWNER_CONSENT_REQUIRED: '仅物主本人可同意、撤展、撤物或放行外客查看本人名下展品。',
  EXHIBIT_READ_ONLY: '受邀外客仅可只读查看已分享展页，严禁写入、修改或摆放物品。',
  STALE_PREVIEW_REVISION: '布局预览或展签已更新，请重新生成预览并核对后再确认。',
  STALE_DECISION_SEQ: '该物品的确认序号已变更，已拒绝旧决定重放，请刷新后再决定。',
  CONSENT_REVOKED_FOR_PREVIEW: '该预览版本已撤展，旧同意不可重放恢复；请重新生成预览或基于最新序号确认。',
  STALE_SHARE_REVISION: '分享受众名单已变更，请刷新后再放行外客。',
  STALE_REVISION: '展览版本已更新，请刷新后再操作。',
  REVISION_REQUIRED: '操作已确认或已修订的展览须携带当前版本号。',
  ACTIVITY_NOT_FOUND: '未找到该同屋小展览，或已无访问权限。',
  ACTIVITY_CLOSED: '该展览已结束，仅保留撤回外客分享权限。',
  ITEM_NOT_FOUND: '未找到对应的参展物品。',
  ITEM_NOT_DISPLAYED: '该物品尚未进入展示态，不可对外授权查看。',
  NO_DISPLAYED_ITEMS: '尚无经物主同意展示的物品，不能开启外客分享。',
  GUEST_NOT_INVITED: '仅可放行当前分享名单内的受邀外客。',
  SELF_INVITE_FORBIDDEN: '不能把自己列入受邀成员。',
  UNKNOWN_ACTION: '不支持的同屋小展览动作。',
  VALIDATION_ERROR: '参数校验未通过，请检查填写内容。',
  MISSING_IDEMPOTENCY_KEY: '写操作缺少幂等键。',
  PRIVATE_ROOM_FORBIDDEN: '卧室为私人空间，严禁设为小展览展区。',
  INVALID_HUB_URL: 'Hub 地址无效，远程须使用 https://，本机测试可用 http://127.0.0.1 或 http://localhost。',
  RESPONSE_TOO_LARGE: 'Hub 响应体超过 1MB 上限。',
  INVALID_JSON: 'Hub 返回了非 JSON 响应。',
  SIDE_EFFECT_INVARIANT_VIOLATION: 'Hub 返回了非法的租约/账本/归属副作用标志，已拒绝采信。',
  ITEM_NOT_OWNED: '本实例模拟鱼生背包中未找到该物品，仅可摆放本人真实拥有的物品。',
  PRIVATE_ITEM_FORBIDDEN: '卧室或私密物品严禁用于同屋小展览。',
  NOT_ITEM_OWNER: '仅物主本人可操作该物品。',
  ITEM_NOT_WILLING_TO_DISPLAY: '该物品尚未标记为可展示，已暂停摆放。',
  ITEM_ALREADY_EXHIBITED: '该物品已在当前展览中，请勿重复摆放。',
  LABEL_NOT_ALLOWED: '当前展签内容或权限不符合要求，未能写入。',
  PREVIEW_REQUIRED: '请先生成布局预览并核对后再确认展示。',
  ITEM_NOT_IN_PREVIEW: '该物品不在当前预览中，请重新生成预览。',
  LIFE_SNAPSHOT_STALE: '模拟鱼生背包快照已超过 24 小时未更新，已暂停摆放，请先刷新模拟鱼生。',
  LIFE_SNAPSHOT_CORRUPT: '模拟鱼生背包快照（life-public.json）已损坏，无法核验归属，已暂停摆放。',
  LIFE_QUARANTINED: '模拟鱼生当前处于对账隔离状态，暂不可核验背包或摆放物品。',
  LIFE_INVENTORY_TRUNCATED: '本实例模拟鱼生背包快照已截断且未包含该项，无法确认归属，已暂停摆放。',
  LIFE_INVENTORY_UNAVAILABLE: '当前未启用模拟鱼生或缺少 life-public.json，无法核验背包归属，已暂停摆放。',
  SLOT_OCCUPIED_WAIT_PEER: '目标展位正被其他已发布展品占用，请等待对方确认新排位或重新生成预览后再确认。',
  ACK_KINDS_REQUIRED: '批量确认事件游标时必须显式指定 kinds，严禁跨扩展盲吞未读事件。',
};

export interface PlayExhibitErrorPayload {
  code: string;
  status: number;
  message: string;
  details?: Record<string, unknown>;
}

export class PlayExhibitHubError extends RoomExhibitError {
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, status = 400, details?: Record<string, unknown>) {
    super(code, message, status);
    this.name = 'PlayExhibitHubError';
    this.details = details;
  }
}

export function mapExhibitHubError(err: unknown): PlayExhibitErrorPayload {
  if (err instanceof PlayExhibitHubError) {
    const code = canonicalExhibitErrorCode(err.code);
    return {
      code,
      status: err.status,
      message: PLAY_EXHIBIT_ERROR_ZH[code] || err.message.replace(new RegExp(`^${err.code}\\s*`), '') || err.message,
      ...(err.details ? { details: err.details } : {}),
    };
  }
  if (err instanceof RoomExhibitError) {
    const code = canonicalExhibitErrorCode(err.code);
    return {
      code,
      status: err.status,
      message: PLAY_EXHIBIT_ERROR_ZH[code] || err.message.replace(new RegExp(`^${err.code}\\s*`), '') || err.message,
    };
  }
  return {
    code: 'HUB_REQUEST_FAILED',
    status: 0,
    message: err instanceof Error ? err.message : String(err),
  };
}

export interface PlayHubEvent {
  id: number;
  activityId: string;
  activityRev: number;
  eventType: string;
  kind: string;
  code: string;
  activityStatus: string;
  currentRev: number;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ExhibitParticipantView {
  petId: string;
  displayName: string;
  role: string;
  receiptStatus: string;
}

export interface ExhibitItemRecord {
  ownerPetId: string;
  itemId: string;
  label: string;
  tag: string;
  labelId: string | null;
  slotIndex: number;
  contentRev: number;
  decisionSeq: number;
  revokedPreviewRevs: number[];
  approvedGuestPetIds: string[];
  retainedShareGuestPetIds: string[];
  state: 'preview' | 'displayed' | string;
  publishedPreviewRev: number | null;
  publishedContentRev: number | null;
  publishedLabelId: string | null;
  updatedAt?: string;
}

export interface ExhibitPreviewSlotView {
  ownerPetId: string;
  itemId: string;
  slotIndex: number;
  contentRev: number;
  labelId: string | null;
  stale: boolean;
}

export interface ExhibitNormalizedLabel {
  labelId: string;
  authorPetId: string;
  text: string;
}

export interface ExhibitPublishedItemView {
  ownerPetId: string;
  itemId: string;
  label: string;
  title: string;
  tag: string;
  labelId: string | null;
  labels: ExhibitNormalizedLabel[];
  ownershipNotice: '归原主所有';
  slotIndex: number;
  contentRev: number;
  previewRev: number;
  allowedGuestPetIds?: string[];
}

export interface ExhibitThemeProposalView {
  proposedByPetId: string;
  theme: string;
  note: string;
  at: string;
}

export interface PlayExhibitView {
  id: string;
  code: string;
  kind: typeof ROOM_EXHIBIT_KIND;
  rev: number;
  status: string;
  visibility: typeof ROOM_EXHIBIT_VISIBILITY_DEFAULT;
  viewerRole: 'resident' | 'guest';
  readOnly: boolean;
  participants: ExhibitParticipantView[];
  theme: string | null;
  roomZone: string | null;
  cornerLabel: string;
  note: string;
  previewRev: number;
  layoutRev: number;
  shareRev: number;
  shareEnabled: boolean;
  sharedViewerPetIds: string[];
  themeProposals: ExhibitThemeProposalView[];
  items: Record<string, ExhibitItemRecord>;
  preview: {
    previewRev: number;
    theme: string | null;
    roomZone: string | null;
    cornerLabel: string;
    note: string;
    slots: Record<string, ExhibitPreviewSlotView>;
  } | null;
  published: {
    theme: string | null;
    roomZone: string | null;
    cornerLabel: string;
    items: ExhibitPublishedItemView[];
  } | null;
  displayedItems: ExhibitPublishedItemView[];
  /** 展签契约说明：Hub B5 为单字段 tag + labelId，本地内存模块为多作者 labels[]；本适配层均提供归一化 labels[]。 */
  labelContract: 'single_tag';
  effects: RoomExhibitEffects;
  replayed?: boolean;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asOptStr(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function asNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function asStrList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function assertValidPublicZone(zone: unknown): string | undefined {
  if (zone === undefined || zone === null) return undefined;
  if (typeof zone !== 'string') return undefined;
  const trimmed = zone.trim();
  if (!trimmed) return '';
  if (/^bedroom($|_)/i.test(trimmed) || trimmed.includes('卧室')) {
    throw new RoomExhibitError('PRIVATE_ROOM_FORBIDDEN', PLAY_EXHIBIT_ERROR_ZH.PRIVATE_ROOM_FORBIDDEN, 403);
  }
  return trimmed.slice(0, 40);
}

/** 硬校验：任何返回出现租约/账本/归属副作用即抛错，确保零副作用不变量。 */
export function assertNoExhibitSideEffects(payloadRaw: unknown, effectsRaw?: unknown): RoomExhibitEffects {
  const p = asObj(payloadRaw);
  const e = asObj(effectsRaw);
  for (const key of ['leaseChanged', 'ledgerChanged', 'ownershipTransferred'] as const) {
    if (p[key] !== undefined && p[key] !== false) {
      throw new PlayExhibitHubError(
        'SIDE_EFFECT_INVARIANT_VIOLATION',
        `${PLAY_EXHIBIT_ERROR_ZH.SIDE_EFFECT_INVARIANT_VIOLATION}（payload.${key}=${String(p[key])}）`,
        502,
      );
    }
    if (e[key] !== undefined && e[key] !== false) {
      throw new PlayExhibitHubError(
        'SIDE_EFFECT_INVARIANT_VIOLATION',
        `${PLAY_EXHIBIT_ERROR_ZH.SIDE_EFFECT_INVARIANT_VIOLATION}（effects.${key}=${String(e[key])}）`,
        502,
      );
    }
  }
  return {
    leaseChanged: false,
    ledgerChanged: false,
    ownershipTransferred: false,
  };
}

function normalizePublishedItem(raw: unknown): ExhibitPublishedItemView {
  const it = asObj(raw);
  const allowed = Array.isArray(it.allowedGuestPetIds) ? asStrList(it.allowedGuestPetIds) : undefined;
  const itemId = asStr(it.itemId);
  const label = asStr(it.label) || asStr(it.title);
  const tag = asStr(it.tag);
  const labelId = asOptStr(it.labelId);
  const rawLabels = Array.isArray(it.labels)
    ? it.labels.map((x) => {
        const o = asObj(x);
        return { labelId: asStr(o.labelId), authorPetId: asStr(o.authorPetId), text: asStr(o.text) };
      }).filter((x) => x.text)
    : [];
  const labels: ExhibitNormalizedLabel[] = rawLabels.length
    ? rawLabels
    : (tag ? [{ labelId: labelId || '', authorPetId: '', text: tag }] : []);
  return {
    ownerPetId: asStr(it.ownerPetId),
    itemId,
    label,
    title: label || itemId,
    tag,
    labelId,
    labels,
    ownershipNotice: '归原主所有',
    slotIndex: asNum(it.slotIndex, 0),
    contentRev: asNum(it.contentRev, 1),
    previewRev: asNum(it.previewRev, 0),
    ...(allowed ? { allowedGuestPetIds: allowed } : {}),
  };
}

/** 将 Hub B5 外客视图（displayedItems/label/tag）无损映射为 Duo RoomExhibitGuestView 结构（items/title/labels/ownershipNotice）。 */
export function toDuoGuestView(view: PlayExhibitView): RoomExhibitGuestView {
  const hasVisible = view.displayedItems.length > 0;
  const roomZone = (hasVisible && view.roomZone ? view.roomZone : null) as SharedPublicRoom | null;
  return {
    viewerRole: 'guest',
    readOnly: true,
    exhibitId: view.id,
    kind: ROOM_EXHIBIT_KIND,
    weekKey: '',
    roomZone,
    cornerLabel: hasVisible ? view.cornerLabel : '',
    shareRev: view.shareRev,
    theme: hasVisible && view.theme !== null ? { title: view.theme } : null,
    items: view.displayedItems.map((it) => ({
      slotIndex: it.slotIndex,
      itemId: it.itemId,
      ownerPetId: it.ownerPetId,
      title: it.title,
      roomZone: (view.roomZone || 'living_room') as SharedPublicRoom,
      ownershipNotice: '归原主所有',
      labels: it.labels,
    })),
    updatedAtMs: Date.now(),
    effects: { leaseChanged: false, ledgerChanged: false, ownershipTransferred: false },
  };
}

function normalizeExhibitView(raw: unknown): PlayExhibitView {
  const r = asObj(raw);
  const p = asObj(r.payload);
  const effects = assertNoExhibitSideEffects(p, r.effects);
  const isGuest = r.readOnlyGuest === true;

  if (isGuest) {
    const displayedItems = (Array.isArray(p.displayedItems) ? p.displayedItems : Array.isArray(p.items) ? p.items : [])
      .map(normalizePublishedItem);
    const hasVisible = displayedItems.length > 0;
    const theme = hasVisible ? asOptStr(p.theme) : null;
    const roomZone = hasVisible ? asOptStr(p.roomZone) : null;
    const cornerLabel = hasVisible ? asStr(p.cornerLabel) : '';
    return {
      id: asStr(r.id),
      code: asStr(r.code),
      kind: ROOM_EXHIBIT_KIND,
      rev: asNum(r.rev, 1),
      status: asStr(r.status),
      visibility: ROOM_EXHIBIT_VISIBILITY_DEFAULT,
      viewerRole: 'guest',
      readOnly: true,
      participants: [],
      theme,
      roomZone,
      cornerLabel,
      note: '',
      previewRev: 0,
      layoutRev: 0,
      shareRev: 0,
      shareEnabled: true,
      sharedViewerPetIds: [],
      themeProposals: [],
      items: {},
      preview: null,
      published: {
        theme,
        roomZone,
        cornerLabel,
        items: displayedItems,
      },
      displayedItems,
      labelContract: 'single_tag',
      effects,
    };
  }

  const itemsRaw = asObj(p.items);
  const items: Record<string, ExhibitItemRecord> = {};
  for (const [ownerId, val] of Object.entries(itemsRaw)) {
    const it = asObj(val);
    if (!asStr(it.itemId)) continue;
    items[ownerId] = {
      ownerPetId: asStr(it.ownerPetId, ownerId),
      itemId: asStr(it.itemId),
      label: asStr(it.label),
      tag: asStr(it.tag),
      labelId: asOptStr(it.labelId),
      slotIndex: asNum(it.slotIndex, 0),
      contentRev: asNum(it.contentRev, 1),
      decisionSeq: asNum(it.decisionSeq, 0),
      revokedPreviewRevs: Array.isArray(it.revokedPreviewRevs) ? it.revokedPreviewRevs.map((x) => asNum(x)).filter(Number.isInteger) : [],
      approvedGuestPetIds: asStrList(it.approvedGuestPetIds),
      retainedShareGuestPetIds: asStrList(it.retainedShareGuestPetIds),
      state: asStr(it.state, 'preview'),
      publishedPreviewRev: it.publishedPreviewRev === null || it.publishedPreviewRev === undefined ? null : asNum(it.publishedPreviewRev),
      publishedContentRev: it.publishedContentRev === null || it.publishedContentRev === undefined ? null : asNum(it.publishedContentRev),
      publishedLabelId: asOptStr(it.publishedLabelId),
      ...(typeof it.updatedAt === 'string' ? { updatedAt: it.updatedAt } : {}),
    };
  }

  const prevRaw = asObj(p.preview);
  const slotsRaw = asObj(prevRaw.slots);
  const slots: Record<string, ExhibitPreviewSlotView> = {};
  for (const [ownerId, val] of Object.entries(slotsRaw)) {
    const s = asObj(val);
    if (!asStr(s.itemId)) continue;
    slots[ownerId] = {
      ownerPetId: asStr(s.ownerPetId, ownerId),
      itemId: asStr(s.itemId),
      slotIndex: asNum(s.slotIndex, 0),
      contentRev: asNum(s.contentRev, 1),
      labelId: asOptStr(s.labelId),
      stale: s.stale === true,
    };
  }

  const pubRaw = asObj(p.published);
  const pubItems = Array.isArray(pubRaw.items) ? pubRaw.items.map(normalizePublishedItem) : [];
  const proposals: ExhibitThemeProposalView[] = Array.isArray(p.themeProposals)
    ? p.themeProposals.map((x) => {
        const o = asObj(x);
        return {
          proposedByPetId: asStr(o.proposedByPetId),
          theme: asStr(o.theme),
          note: asStr(o.note),
          at: asStr(o.at),
        };
      })
    : [];

  const participants: ExhibitParticipantView[] = Array.isArray(r.participants)
    ? r.participants.map((x) => {
        const o = asObj(x);
        return {
          petId: asStr(o.petId),
          displayName: asStr(o.displayName, asStr(o.petId)),
          role: asStr(o.role),
          receiptStatus: asStr(o.receiptStatus),
        };
      })
    : [];

  return {
    id: asStr(r.id),
    code: asStr(r.code),
    kind: ROOM_EXHIBIT_KIND,
    rev: asNum(r.rev, 1),
    status: asStr(r.status),
    visibility: ROOM_EXHIBIT_VISIBILITY_DEFAULT,
    viewerRole: 'resident',
    readOnly: false,
    participants,
    theme: asOptStr(p.theme),
    roomZone: asOptStr(p.roomZone),
    cornerLabel: asStr(p.cornerLabel),
    note: asStr(p.note),
    previewRev: asNum(p.previewRev, 0),
    layoutRev: asNum(p.layoutRev, 0),
    shareRev: asNum(p.shareRev, 0),
    shareEnabled: p.shareEnabled === true,
    sharedViewerPetIds: asStrList(p.sharedViewerPetIds),
    themeProposals: proposals,
    items,
    preview: {
      previewRev: asNum(prevRaw.previewRev, asNum(p.previewRev, 0)),
      theme: asOptStr(prevRaw.theme),
      roomZone: asOptStr(prevRaw.roomZone),
      cornerLabel: asStr(prevRaw.cornerLabel),
      note: asStr(prevRaw.note),
      slots,
    },
    published: {
      theme: asOptStr(pubRaw.theme),
      roomZone: asOptStr(pubRaw.roomZone),
      cornerLabel: asStr(pubRaw.cornerLabel),
      items: pubItems,
    },
    displayedItems: pubItems,
    labelContract: 'single_tag',
    effects,
    ...(typeof r.replayed === 'boolean' ? { replayed: r.replayed } : {}),
  };
}

function makeIdempotencyKey(explicit?: string): string {
  const k = typeof explicit === 'string' ? explicit.trim() : '';
  return k ? k.slice(0, 100) : `exh_${randomUUID().replaceAll('-', '')}`;
}

export class PlayExhibitHubClient {
  readonly hubUrl: string;
  readonly token: string;
  readonly petId: string;
  readonly timeoutMs: number;
  readonly publicRooms = ROOM_EXHIBIT_PUBLIC_ROOMS;

  constructor(hubUrl: string, token: string, petId: string, opts: { timeoutMs?: number } = {}) {
    const base = normCloudHubUrl(hubUrl);
    if (!base) {
      throw new PlayExhibitHubError('INVALID_HUB_URL', PLAY_EXHIBIT_ERROR_ZH.INVALID_HUB_URL, 0);
    }
    this.hubUrl = base;
    this.token = token;
    this.petId = petId;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { body?: unknown; idempotencyKey?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (opts.idempotencyKey) headers['Idempotency-Key'] = makeIdempotencyKey(opts.idempotencyKey);
    let rawBody: string | undefined;
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      rawBody = JSON.stringify(opts.body);
    }
    const resp = await fetch(`${this.hubUrl}${path}`, {
      method,
      headers,
      body: rawBody,
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const maxBytes = 1_048_576;
    const contentLen = Number(resp.headers.get('content-length') || 0);
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      try { await resp.body?.cancel(); } catch { /* ignore */ }
      throw new PlayExhibitHubError('RESPONSE_TOO_LARGE', PLAY_EXHIBIT_ERROR_ZH.RESPONSE_TOO_LARGE, resp.status || 413);
    }
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new PlayExhibitHubError('RESPONSE_TOO_LARGE', PLAY_EXHIBIT_ERROR_ZH.RESPONSE_TOO_LARGE, resp.status || 413);
    }
    let parsed: { ok?: boolean; data?: T; error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!resp.ok || parsed?.ok === false) {
      const code = canonicalExhibitErrorCode(parsed?.error?.code || `HTTP_${resp.status}`);
      const message = PLAY_EXHIBIT_ERROR_ZH[code] || parsed?.error?.message || `Hub 请求失败（HTTP ${resp.status}）`;
      throw new PlayExhibitHubError(code, message, resp.status, parsed?.error?.details);
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new PlayExhibitHubError('INVALID_JSON', PLAY_EXHIBIT_ERROR_ZH.INVALID_JSON, resp.status);
    }
    return (parsed.data !== undefined ? parsed.data : parsed) as T;
  }

  async listExhibits(opts: { direction?: 'all' | 'sent' | 'received'; statuses?: string[]; q?: string; limit?: number; includeSharedGuest?: boolean } = {}): Promise<{
    serverNow: string;
    activities: PlayExhibitView[];
  }> {
    const q = new URLSearchParams({ kind: ROOM_EXHIBIT_KIND });
    if (opts.direction) q.set('direction', opts.direction);
    if (opts.statuses?.length) q.set('status', opts.statuses.join(','));
    if (opts.q?.trim()) q.set('q', opts.q.trim());
    if (opts.includeSharedGuest === true) q.set('includeSharedGuest', 'true');
    if (typeof opts.limit === 'number' && Number.isFinite(opts.limit)) q.set('limit', String(Math.floor(opts.limit)));
    const data = await this.request<{ serverNow?: string; activities?: unknown[] }>('GET', `/v1/play/activities?${q.toString()}`);
    return {
      serverNow: asStr(data.serverNow),
      activities: Array.isArray(data.activities) ? data.activities.map(normalizeExhibitView) : [],
    };
  }

  async syncEvents(opts: { afterId?: number; limit?: number; kinds?: string[] } = {}): Promise<{
    serverNow: string;
    events: PlayHubEvent[];
    nextAfterId: number;
    hasMore: boolean;
    unackedCount: number;
  }> {
    const kinds = (opts.kinds && opts.kinds.length > 0 ? opts.kinds : [ROOM_EXHIBIT_KIND])
      .map((s) => s.trim()).filter(Boolean);
    const q = new URLSearchParams();
    if (typeof opts.afterId === 'number' && Number.isSafeInteger(opts.afterId) && opts.afterId >= 0) {
      q.set('after_id', String(opts.afterId));
    }
    if (typeof opts.limit === 'number' && Number.isFinite(opts.limit)) {
      q.set('limit', String(Math.max(1, Math.min(100, Math.floor(opts.limit)))));
    }
    if (kinds.length > 0) q.set('kinds', kinds.join(','));
    const data = await this.request<{
      serverNow?: string;
      events?: unknown[];
      nextAfterId?: number;
      hasMore?: boolean;
      unackedCount?: number;
    }>('GET', `/v1/play/events?${q.toString()}`);
    const events: PlayHubEvent[] = Array.isArray(data.events)
      ? data.events.map((raw) => {
          const e = asObj(raw);
          return {
            id: asNum(e.id, 0),
            activityId: asStr(e.activityId),
            activityRev: asNum(e.activityRev, 1),
            eventType: asStr(e.eventType),
            kind: asStr(e.kind),
            code: asStr(e.code),
            activityStatus: asStr(e.activityStatus),
            currentRev: asNum(e.currentRev, 1),
            payload: asObj(e.payload),
            createdAt: asStr(e.createdAt),
          };
        })
      : [];
    return {
      serverNow: asStr(data.serverNow),
      events,
      nextAfterId: asNum(data.nextAfterId, opts.afterId ?? 0),
      hasMore: data.hasMore === true,
      unackedCount: asNum(data.unackedCount, 0),
    };
  }

  async ackEvents(input: { eventIds?: number[]; upToId?: number; kinds?: string[] }): Promise<{ ackedCount: number }> {
    const eventIds = Array.isArray(input.eventIds)
      ? [...new Set(input.eventIds.filter((n) => Number.isSafeInteger(n) && n > 0))]
      : [];
    if (eventIds.length > 0) {
      const out = await this.request<{ ackedCount?: number }>('POST', '/v1/play/events/ack', {
        body: { eventIds },
      });
      return { ackedCount: asNum(out.ackedCount, 0) };
    }
    if (input.upToId !== undefined) {
      const kinds = Array.isArray(input.kinds) ? input.kinds.map((s) => s.trim()).filter(Boolean) : [];
      if (kinds.length === 0) {
        throw new PlayExhibitHubError('ACK_KINDS_REQUIRED', PLAY_EXHIBIT_ERROR_ZH.ACK_KINDS_REQUIRED, 400);
      }
      if (!Number.isSafeInteger(input.upToId) || input.upToId <= 0) {
        throw new PlayExhibitHubError('VALIDATION_ERROR', 'upToId 必须为正整数。', 400);
      }
      const out = await this.request<{ ackedCount?: number }>('POST', '/v1/play/events/ack', {
        body: { upToId: input.upToId, kinds },
      });
      return { ackedCount: asNum(out.ackedCount, 0) };
    }
    return { ackedCount: 0 };
  }

  async getExhibit(idOrCode: string): Promise<PlayExhibitView> {
    const id = idOrCode.trim();
    if (!id) throw new PlayExhibitHubError('VALIDATION_ERROR', '请输入展览编号或口令。', 400);
    const data = await this.request<unknown>('GET', `/v1/play/activities/${encodeURIComponent(id)}`);
    return normalizeExhibitView(data);
  }

  async createExhibit(input: {
    inviteePetIds: string[];
    theme: string;
    roomZone?: string;
    cornerLabel?: string;
    note?: string;
    replyDeadline?: string;
    idempotencyKey?: string;
  }): Promise<PlayExhibitView> {
    const inviteePetIds = [...new Set((input.inviteePetIds || []).map((x) => x.trim()).filter(Boolean))];
    if (!inviteePetIds.length) {
      throw new PlayExhibitHubError('VALIDATION_ERROR', '请至少填写一位同住室友的 petId。', 400);
    }
    if (inviteePetIds.includes(this.petId)) {
      throw new PlayExhibitHubError('SELF_INVITE_FORBIDDEN', PLAY_EXHIBIT_ERROR_ZH.SELF_INVITE_FORBIDDEN, 400);
    }
    const theme = (input.theme || '').trim().slice(0, 60);
    if (!theme) throw new PlayExhibitHubError('VALIDATION_ERROR', '展览主题不能为空。', 400);
    const roomZone = assertValidPublicZone(input.roomZone);
    const replyDeadline = input.replyDeadline || new Date(Date.now() + 7 * 86_400_000).toISOString();
    const data = await this.request<unknown>('POST', '/v1/play/activities', {
      idempotencyKey: makeIdempotencyKey(input.idempotencyKey),
      body: {
        kind: ROOM_EXHIBIT_KIND,
        visibility: ROOM_EXHIBIT_VISIBILITY_DEFAULT,
        inviteePetIds,
        replyDeadline,
        payload: {
          theme,
          ...(roomZone !== undefined ? { roomZone } : {}),
          ...(input.cornerLabel?.trim() ? { cornerLabel: input.cornerLabel.trim().slice(0, 40) } : {}),
          ...(input.note?.trim() ? { note: input.note.trim().slice(0, 200) } : {}),
        },
      },
    });
    return normalizeExhibitView(data);
  }

  async runAction(
    idOrCode: string,
    expectedRev: number,
    action: PlayExhibitAction,
    data: Record<string, unknown> = {},
    idempotencyKey?: string,
  ): Promise<PlayExhibitView> {
    if ((action as string) === 'approve_display') {
      throw new PlayExhibitHubError('UNKNOWN_ACTION', '已禁用旧 approve_display 别名，请统一使用强制校号的 consent_display。', 400);
    }
    if (!(PLAY_EXHIBIT_ACTIONS as readonly string[]).includes(action)) {
      throw new PlayExhibitHubError('UNKNOWN_ACTION', `${PLAY_EXHIBIT_ERROR_ZH.UNKNOWN_ACTION}（${action}）`, 400);
    }
    if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 1) {
      throw new PlayExhibitHubError('VALIDATION_ERROR', 'expectedRev 必须为正整数。', 400);
    }
    const id = idOrCode.trim();
    if (!id) throw new PlayExhibitHubError('VALIDATION_ERROR', '缺少展览编号。', 400);
    const out = await this.request<unknown>('POST', `/v1/play/activities/${encodeURIComponent(id)}/action`, {
      idempotencyKey: makeIdempotencyKey(idempotencyKey),
      body: { expectedRev, action, data },
    });
    return normalizeExhibitView(out);
  }

  proposeTheme(
    id: string,
    rev: number,
    input: { theme: string; note?: string; activate?: boolean; roomZone?: string; cornerLabel?: string },
    key?: string,
  ): Promise<PlayExhibitView> {
    const roomZone = assertValidPublicZone(input.roomZone);
    return this.runAction(id, rev, 'propose_theme', {
      theme: input.theme,
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.activate === true ? { activate: true } : {}),
      ...(roomZone !== undefined ? { roomZone } : {}),
      ...(input.cornerLabel !== undefined ? { cornerLabel: input.cornerLabel } : {}),
    }, key);
  }

  selectTheme(
    id: string,
    rev: number,
    input: { theme: string; roomZone?: string; cornerLabel?: string; note?: string },
    key?: string,
  ): Promise<PlayExhibitView> {
    const roomZone = assertValidPublicZone(input.roomZone);
    return this.runAction(id, rev, 'select_theme', {
      theme: input.theme,
      ...(roomZone !== undefined ? { roomZone } : {}),
      ...(input.cornerLabel !== undefined ? { cornerLabel: input.cornerLabel } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
    }, key);
  }

  pickItem(id: string, rev: number, input: { itemId: string; label: string }, key?: string): Promise<PlayExhibitView> {
    return this.runAction(id, rev, 'pick_item', {
      itemId: input.itemId,
      label: input.label,
    }, key);
  }

  writeTag(id: string, rev: number, input: { itemOwnerPetId: string; tag: string }, key?: string): Promise<PlayExhibitView> {
    return this.runAction(id, rev, 'write_tag', {
      itemOwnerPetId: input.itemOwnerPetId,
      tag: input.tag,
    }, key);
  }

  generatePreview(id: string, rev: number, input: { compact?: boolean } = {}, key?: string): Promise<PlayExhibitView> {
    return this.runAction(id, rev, 'generate_preview', input.compact ? { compact: true } : {}, key);
  }

  /** 强制校号 consent_display：不接受缺失 expectedPreviewRev，不依赖旧 approve_display。 */
  consentDisplay(
    id: string,
    rev: number,
    input: { consent: boolean; expectedPreviewRev: number; expectedDecisionSeq?: number; ownerPetId?: string },
    key?: string,
  ): Promise<PlayExhibitView> {
    if (typeof input.consent !== 'boolean') {
      throw new PlayExhibitHubError('VALIDATION_ERROR', 'consent 必须为布尔值。', 400);
    }
    if (typeof input.expectedPreviewRev !== 'number' || !Number.isSafeInteger(input.expectedPreviewRev) || input.expectedPreviewRev < 1) {
      throw new PlayExhibitHubError('VALIDATION_ERROR', 'consent_display 必须显式传入正整数 expectedPreviewRev。', 400);
    }
    return this.runAction(id, rev, 'consent_display', {
      consent: input.consent,
      expectedPreviewRev: input.expectedPreviewRev,
      ...(input.expectedDecisionSeq !== undefined ? { expectedDecisionSeq: input.expectedDecisionSeq } : {}),
      ...(input.ownerPetId !== undefined ? { ownerPetId: input.ownerPetId } : {}),
    }, key);
  }

  /** 撤物：移除展品并保留其余物品原 slotIndex，未签槽位标 stale。 */
  withdrawItem(id: string, rev: number, input: { ownerPetId?: string } = {}, key?: string): Promise<PlayExhibitView> {
    return this.runAction(id, rev, 'withdraw_item', input.ownerPetId ? { ownerPetId: input.ownerPetId } : {}, key);
  }

  /** 撤展：保留本地物品记录，移出 published 并拉黑当前 previewRev 防旧同意复活。 */
  revokeDisplay(id: string, rev: number, input: { ownerPetId?: string } = {}, key?: string): Promise<PlayExhibitView> {
    return this.runAction(id, rev, 'revoke_display', input.ownerPetId ? { ownerPetId: input.ownerPetId } : {}, key);
  }

  /** 分享与撤权：开启/更新/关闭外客分享（撤分享在终态下仍始终生效）。 */
  setShare(
    id: string,
    rev: number,
    input: { enabled: boolean; sharedViewerPetIds: string[] },
    key?: string,
  ): Promise<PlayExhibitView> {
    const enabled = input.enabled === true;
    const sharedViewerPetIds = enabled
      ? [...new Set((input.sharedViewerPetIds || []).map((x) => x.trim()).filter(Boolean))]
      : [];
    return this.runAction(id, rev, 'set_share', { enabled, sharedViewerPetIds }, key);
  }

  /** 扩客逐物放行：仅物主本人可放行已受邀名单内的外客查看自己已展示物品。 */
  async approveShareGuests(
    id: string,
    rev: number,
    input: { guestPetIds: string[]; expectedShareRev?: number; ownerPetId?: string },
    key?: string,
  ): Promise<PlayExhibitView> {
    if (
      input.expectedShareRev !== undefined
      && (typeof input.expectedShareRev !== 'number' || !Number.isSafeInteger(input.expectedShareRev) || input.expectedShareRev < 0)
    ) {
      throw new PlayExhibitHubError('VALIDATION_ERROR', 'expectedShareRev 必须为非负整数。', 400);
    }
    const guestPetIds = [...new Set((input.guestPetIds || []).map((x) => x.trim()).filter(Boolean))];
    return this.runAction(id, rev, 'approve_share_guests', {
      guestPetIds,
      ...(input.expectedShareRev !== undefined ? { expectedShareRev: input.expectedShareRev } : {}),
      ...(input.ownerPetId !== undefined ? { ownerPetId: input.ownerPetId } : {}),
    }, key);
  }

  /** 结束活动（进入 withdrawn 终态；终态后撤分享仍可通过 setShare 生效）。 */
  async withdrawExhibit(idOrCode: string, expectedRev: number, reason = '', key?: string): Promise<PlayExhibitView> {
    const id = idOrCode.trim();
    if (!id) throw new PlayExhibitHubError('VALIDATION_ERROR', '缺少展览编号。', 400);
    if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 1) {
      throw new PlayExhibitHubError('VALIDATION_ERROR', 'expectedRev 必须为正整数。', 400);
    }
    const out = await this.request<unknown>('POST', `/v1/play/activities/${encodeURIComponent(id)}/withdraw`, {
      idempotencyKey: makeIdempotencyKey(key),
      body: {
        expectedRev,
        ...(reason.trim() ? { reason: reason.trim().slice(0, 300) } : {}),
      },
    });
    return normalizeExhibitView(out);
  }
}
