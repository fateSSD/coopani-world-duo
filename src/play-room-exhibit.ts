/**
 * 「一起玩」Batch 3A · 12 同屋小展览（room_exhibit）独立领域模块。
 *
 * 硬边界（对齐《一起玩-12份活动小样》§12 与《街坊邀约与共同活动规划-v2》§6 / B07）：
 * - 零侵入独立模块：不读写 Hub 租约表、家庭账本、资金字段或 life-state.json；
 *   所有返回值显式携带 { leaseChanged: false, ledgerChanged: false, ownershipTransferred: false }。
 * - 动态成员集合与主题：按唯一 petId 校验同住成员与受邀外客，绝不写死示例名。
 * - 公共空间边界：复用 shared-lease 的 SHARED_PUBLIC_ROOMS，严禁占用卧室（bedroom）。
 * - 物主显式授权：仅本人可挑取自己拥有且愿意展示的物品；改主题/布局/展签后须经物主按最新 previewRev
 *   显式同意才进入展示态；未同意保持草稿，随时可撤回撤展。
 * - 外客严格只读：受邀非同住朋友仅可查看已分享展页（已同意展示物品与核准展签快照），
 *   严禁摆物、改主题、写展签或窥探草稿；撤回分享后外客立即不可见，同住本地记录保持完整。
 */

import { randomUUID } from 'node:crypto';
import { SHARED_PUBLIC_ROOMS, type SharedPublicRoom } from './shared-lease.ts';

export const ROOM_EXHIBIT_KIND = 'room_exhibit' as const;
export const ROOM_EXHIBIT_VISIBILITY_DEFAULT = 'private' as const;
export const ROOM_EXHIBIT_PUBLIC_ROOMS = SHARED_PUBLIC_ROOMS;

const RESERVED_PET_IDS = new Set(['human', 'all']);
const PUBLIC_ROOM_SET = new Set<string>(SHARED_PUBLIC_ROOMS);

const MAX_LEN = {
  theme: 80,
  note: 160,
  title: 60,
  label: 120,
  corner: 40,
  reason: 120,
  itemId: 80,
  weekKey: 16,
} as const;

export interface RoomExhibitEffects {
  readonly leaseChanged: false;
  readonly ledgerChanged: false;
  readonly ownershipTransferred: false;
}

function noSideEffects(): RoomExhibitEffects {
  return {
    leaseChanged: false,
    ledgerChanged: false,
    ownershipTransferred: false,
  };
}

export class RoomExhibitError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(`${code} ${message}`);
    this.name = 'RoomExhibitError';
    this.code = code;
    this.status = status;
  }
}

export type RoomExhibitStatus = 'draft' | 'preview' | 'displayed';
export type RoomExhibitDisplayState = 'draft' | 'displayed';

export interface OwnershipLookupResult {
  owned: boolean;
  title?: string;
  isPrivate?: boolean;
}

export type OwnershipLookup = (petId: string, itemId: string) => OwnershipLookupResult;

export interface RoomExhibitStoreOptions {
  now?: () => number;
  /** 可选只读物品归属核验回调（防止调用方伪造 ownerPetId 拿走室友私有物）。 */
  ownershipLookup?: OwnershipLookup;
}

export interface RoomExhibitThemeProposal {
  proposalId: string;
  proposerPetId: string;
  title: string;
  note?: string;
  createdAtMs: number;
}

export interface RoomExhibitItemConsent {
  previewRev: number;
  decisionSeq: number;
  consentedAtMs: number;
  consentedByPetId: string;
  consentedLabelIds: string[];
  approvedGuestPetIds: string[];
}

export interface RoomExhibitItem {
  itemId: string;
  ownerPetId: string;
  title: string;
  roomZone: SharedPublicRoom;
  willingToDisplay: true;
  allowLabels: boolean;
  ownerNote?: string;
  contentRev: number;
  decisionSeq: number;
  revokedPreviewRevs: number[];
  /** 仅用于同主未撤展时刷新预览沿用已获批受众；撤展/撤分享时立即清理。 */
  retainedShareGuestPetIds: string[];
  displayState: RoomExhibitDisplayState;
  ownerConsent: RoomExhibitItemConsent | null;
  selectedAtMs: number;
}

export interface RoomExhibitLabel {
  labelId: string;
  itemId: string;
  itemOwnerPetId: string;
  authorPetId: string;
  text: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface RoomExhibitPreviewLabel {
  labelId: string;
  authorPetId: string;
  text: string;
}

export interface RoomExhibitPreviewSlot {
  slotIndex: number;
  itemId: string;
  ownerPetId: string;
  title: string;
  roomZone: SharedPublicRoom;
  ownerNote?: string;
  contentRev: number;
  stale?: boolean;
  labels: RoomExhibitPreviewLabel[];
}

export interface RoomExhibitPublishedItem {
  slotIndex: number;
  itemId: string;
  ownerPetId: string;
  title: string;
  roomZone: SharedPublicRoom;
  ownerNote?: string;
  ownershipNotice: '归原主所有';
  previewRev: number;
  decisionSeq: number;
  labels: RoomExhibitPreviewLabel[];
  allowedGuestPetIds: string[];
}

export interface RoomExhibitPublishedSnapshot {
  previewRev: number;
  roomZone: SharedPublicRoom;
  cornerLabel: string;
  theme: {
    title: string;
    note?: string;
  };
  items: RoomExhibitPublishedItem[];
  updatedAtMs: number;
}

export interface RoomExhibitPreview {
  previewRev: number;
  roomZone: SharedPublicRoom;
  cornerLabel: string;
  theme: {
    proposalId: string;
    title: string;
    proposerPetId: string;
    note?: string;
  };
  slots: RoomExhibitPreviewSlot[];
  createdByPetId: string;
  createdAtMs: number;
}

export interface RoomExhibitShareState {
  shared: boolean;
  shareRev: number;
  invitedGuestPetIds: string[];
  updatedAtMs: number;
}

export interface RoomExhibitHistoryEntry {
  seq: number;
  action: string;
  actorPetId: string;
  targetId?: string;
  note?: string;
  atMs: number;
}

interface RoomExhibitRecord {
  exhibitId: string;
  kind: typeof ROOM_EXHIBIT_KIND;
  visibility: typeof ROOM_EXHIBIT_VISIBILITY_DEFAULT;
  weekKey: string;
  residentPetIds: string[];
  roomZone: SharedPublicRoom;
  cornerLabel: string;
  status: RoomExhibitStatus;
  layoutRev: number;
  activeThemeProposalId: string | null;
  themeProposals: RoomExhibitThemeProposal[];
  items: RoomExhibitItem[];
  labels: RoomExhibitLabel[];
  preview: RoomExhibitPreview | null;
  published: RoomExhibitPublishedSnapshot | null;
  shareState: RoomExhibitShareState;
  history: RoomExhibitHistoryEntry[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface RoomExhibitResidentView {
  viewerRole: 'resident';
  readOnly: false;
  exhibitId: string;
  kind: typeof ROOM_EXHIBIT_KIND;
  visibility: typeof ROOM_EXHIBIT_VISIBILITY_DEFAULT;
  weekKey: string;
  residentPetIds: string[];
  roomZone: SharedPublicRoom;
  cornerLabel: string;
  status: RoomExhibitStatus;
  layoutRev: number;
  activeThemeProposalId: string | null;
  themeProposals: RoomExhibitThemeProposal[];
  items: RoomExhibitItem[];
  labels: RoomExhibitLabel[];
  preview: RoomExhibitPreview | null;
  published: RoomExhibitPublishedSnapshot | null;
  shareState: RoomExhibitShareState;
  history: RoomExhibitHistoryEntry[];
  createdAtMs: number;
  updatedAtMs: number;
  effects: RoomExhibitEffects;
}

export interface RoomExhibitGuestItemView {
  slotIndex: number;
  itemId: string;
  ownerPetId: string;
  title: string;
  roomZone: SharedPublicRoom;
  ownerNote?: string;
  ownershipNotice: '归原主所有';
  labels: RoomExhibitPreviewLabel[];
}

export interface RoomExhibitGuestView {
  viewerRole: 'guest';
  readOnly: true;
  exhibitId: string;
  kind: typeof ROOM_EXHIBIT_KIND;
  weekKey: string;
  roomZone: SharedPublicRoom | null;
  cornerLabel: string;
  shareRev: number;
  theme: {
    title: string;
    note?: string;
  } | null;
  items: RoomExhibitGuestItemView[];
  updatedAtMs: number;
  effects: RoomExhibitEffects;
}

export interface RoomExhibitMutationResult {
  exhibit: RoomExhibitResidentView;
  effects: RoomExhibitEffects;
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function requirePetId(raw: unknown, field = 'petId'): string {
  const id = cleanText(raw, 80);
  if (!id || RESERVED_PET_IDS.has(id)) {
    throw new RoomExhibitError('INVALID_PET_ID', `${field} 必须是非空唯一宠物标识，且不能为 human 或 all。`, 400);
  }
  return id;
}

function requireRoomZone(raw: unknown, fallback?: SharedPublicRoom): SharedPublicRoom {
  if (raw === undefined || raw === null || raw === '') {
    return fallback ?? 'living_room';
  }
  const zone = cleanText(raw, 32);
  if (zone === 'bedroom' || zone.startsWith('bedroom_')) {
    throw new RoomExhibitError('PRIVATE_ROOM_FORBIDDEN', '卧室为私人空间，严禁设为小展览展区。', 403);
  }
  if (!PUBLIC_ROOM_SET.has(zone)) {
    throw new RoomExhibitError(
      'INVALID_ROOM_ZONE',
      `展区仅限公共空间（${SHARED_PUBLIC_ROOMS.join('/')}）。`,
      400,
    );
  }
  return zone as SharedPublicRoom;
}

function isoWeekKey(ms: number): string {
  const d = new Date(ms);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function isItemCurrentlyDisplayed(item: RoomExhibitItem, published: RoomExhibitPublishedSnapshot | null): boolean {
  return Boolean(
    published &&
    item.displayState === 'displayed' &&
    item.ownerConsent &&
    item.ownerConsent.previewRev === published.previewRev &&
    published.items.some((entry) => entry.itemId === item.itemId && entry.ownerPetId === item.ownerPetId),
  );
}

function recomputeStatus(rec: RoomExhibitRecord): void {
  const hasDisplayed = rec.items.some((item) => isItemCurrentlyDisplayed(item, rec.published));
  if (hasDisplayed) {
    rec.status = 'displayed';
    return;
  }
  rec.status = rec.preview ? 'preview' : 'draft';
}

function removeFromPublished(rec: RoomExhibitRecord, itemId: string, nowMs: number): void {
  if (!rec.published) return;
  const next = rec.published.items.filter((entry) => entry.itemId !== itemId);
  rec.published = next.length > 0 ? { ...rec.published, items: next, updatedAtMs: nowMs } : null;
}

function slotLabelsMatchCurrent(rec: RoomExhibitRecord, slot: RoomExhibitPreviewSlot): boolean {
  const current = rec.labels.filter((lbl) => lbl.itemId === slot.itemId);
  if (current.length !== slot.labels.length) return false;
  const slotIds = new Set(slot.labels.map((lbl) => lbl.labelId));
  return current.every((lbl) => slotIds.has(lbl.labelId));
}

function recordHistory(
  rec: RoomExhibitRecord,
  action: string,
  actorPetId: string,
  atMs: number,
  targetId?: string,
  note?: string,
): void {
  rec.history.push({
    seq: rec.history.length + 1,
    action,
    actorPetId,
    ...(targetId ? { targetId } : {}),
    ...(note ? { note: cleanText(note, MAX_LEN.reason) } : {}),
    atMs,
  });
  rec.updatedAtMs = atMs;
}

function toResidentView(rec: RoomExhibitRecord): RoomExhibitResidentView {
  return structuredClone({
    viewerRole: 'resident' as const,
    readOnly: false as const,
    exhibitId: rec.exhibitId,
    kind: rec.kind,
    visibility: rec.visibility,
    weekKey: rec.weekKey,
    residentPetIds: rec.residentPetIds,
    roomZone: rec.roomZone,
    cornerLabel: rec.cornerLabel,
    status: rec.status,
    layoutRev: rec.layoutRev,
    activeThemeProposalId: rec.activeThemeProposalId,
    themeProposals: rec.themeProposals,
    items: rec.items,
    labels: rec.labels,
    preview: rec.preview,
    published: rec.published,
    shareState: rec.shareState,
    history: rec.history,
    createdAtMs: rec.createdAtMs,
    updatedAtMs: rec.updatedAtMs,
    effects: noSideEffects(),
  });
}

function toGuestView(rec: RoomExhibitRecord, viewerPetId: string): RoomExhibitGuestView {
  // 外客页头与展品全部取自 rec.published 同一已核准快照，绝不读取 rec.preview / rec.roomZone / rec.themeProposals。
  const items: RoomExhibitGuestItemView[] = [];
  if (rec.published) {
    for (const entry of rec.published.items) {
      if (!entry.allowedGuestPetIds.includes(viewerPetId)) continue;
      items.push({
        slotIndex: entry.slotIndex,
        itemId: entry.itemId,
        ownerPetId: entry.ownerPetId,
        title: entry.title,
        roomZone: entry.roomZone,
        ...(entry.ownerNote ? { ownerNote: entry.ownerNote } : {}),
        ownershipNotice: entry.ownershipNotice,
        labels: entry.labels,
      });
    }
  }
  const hasVisible = items.length > 0 && rec.published !== null;
  return structuredClone({
    viewerRole: 'guest' as const,
    readOnly: true as const,
    exhibitId: rec.exhibitId,
    kind: rec.kind,
    weekKey: rec.weekKey,
    roomZone: hasVisible ? rec.published!.roomZone : null,
    cornerLabel: hasVisible ? rec.published!.cornerLabel : '',
    shareRev: rec.shareState.shareRev,
    theme: hasVisible ? { ...rec.published!.theme } : null,
    items,
    updatedAtMs: rec.updatedAtMs,
    effects: noSideEffects(),
  });
}

function invalidatePreviewForLayoutChange(rec: RoomExhibitRecord): void {
  rec.layoutRev += 1;
  rec.preview = null;
  rec.published = null;
  for (const item of rec.items) {
    item.displayState = 'draft';
    item.ownerConsent = null;
  }
  recomputeStatus(rec);
}

export class RoomExhibitStore {
  private readonly exhibits = new Map<string, RoomExhibitRecord>();
  private readonly now: () => number;
  private readonly ownershipLookup?: OwnershipLookup;

  constructor(opts: RoomExhibitStoreOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.ownershipLookup = opts.ownershipLookup;
  }

  private getResidentAuthorized(exhibitId: string, actorPetIdRaw: string): { rec: RoomExhibitRecord; actorPetId: string } {
    const rec = this.exhibits.get(cleanText(exhibitId, 80));
    const actorPetId = requirePetId(actorPetIdRaw, 'actorPetId');
    if (!rec) {
      throw new RoomExhibitError('EXHIBIT_NOT_FOUND', '未找到可操作的同屋小展览。', 404);
    }
    if (rec.residentPetIds.includes(actorPetId)) {
      return { rec, actorPetId };
    }
    if (rec.shareState.shared && rec.shareState.invitedGuestPetIds.includes(actorPetId)) {
      throw new RoomExhibitError('GUEST_READ_ONLY', '受邀外客仅可查看已分享的展页，严禁进屋摆物、改主题或写展签。', 403);
    }
    throw new RoomExhibitError('EXHIBIT_NOT_FOUND', '未找到可操作的同屋小展览。', 404);
  }

  private mutationResult(rec: RoomExhibitRecord): RoomExhibitMutationResult {
    return {
      exhibit: toResidentView(rec),
      effects: noSideEffects(),
    };
  }

  /** 创建本周同屋小展览草稿（默认私密，不改变任何租约或账本）。 */
  createExhibit(input: {
    creatorPetId: string;
    residentPetIds: string[];
    weekKey?: string;
    roomZone?: string;
    cornerLabel?: string;
    initialTheme?: { title: string; note?: string };
  }): RoomExhibitMutationResult {
    const creatorPetId = requirePetId(input?.creatorPetId, 'creatorPetId');
    if (!Array.isArray(input?.residentPetIds)) {
      throw new RoomExhibitError('INVALID_RESIDENTS', 'residentPetIds 必须为同住成员 petId 数组。', 400);
    }
    const residents = [...new Set(input.residentPetIds.map((id) => requirePetId(id, 'residentPetIds')))];
    if (residents.length < 2) {
      throw new RoomExhibitError('INVALID_RESIDENTS', '同屋小展览至少需要 2 位同住成员。', 400);
    }
    if (!residents.includes(creatorPetId)) {
      throw new RoomExhibitError('CREATOR_NOT_RESIDENT', '发起人必须是同住成员。', 403);
    }

    const nowMs = this.now();
    const roomZone = requireRoomZone(input.roomZone, 'living_room');
    const cornerLabel = cleanText(input.cornerLabel, MAX_LEN.corner) || '公共展示角';
    const weekKey = cleanText(input.weekKey, MAX_LEN.weekKey) || isoWeekKey(nowMs);
    const exhibitId = `exh_${randomUUID().slice(0, 12)}`;

    const rec: RoomExhibitRecord = {
      exhibitId,
      kind: ROOM_EXHIBIT_KIND,
      visibility: ROOM_EXHIBIT_VISIBILITY_DEFAULT,
      weekKey,
      residentPetIds: residents,
      roomZone,
      cornerLabel,
      status: 'draft',
      layoutRev: 0,
      activeThemeProposalId: null,
      themeProposals: [],
      items: [],
      labels: [],
      preview: null,
      published: null,
      shareState: {
        shared: false,
        shareRev: 0,
        invitedGuestPetIds: [],
        updatedAtMs: nowMs,
      },
      history: [],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    recordHistory(rec, 'create_exhibit', creatorPetId, nowMs, exhibitId);

    if (input.initialTheme) {
      const title = cleanText(input.initialTheme.title, MAX_LEN.theme);
      if (!title) {
        throw new RoomExhibitError('INVALID_THEME', '主题标题不能为空。', 400);
      }
      const note = cleanText(input.initialTheme.note, MAX_LEN.note);
      const proposalId = `thm_${randomUUID().slice(0, 8)}`;
      rec.themeProposals.push({
        proposalId,
        proposerPetId: creatorPetId,
        title,
        ...(note ? { note } : {}),
        createdAtMs: nowMs,
      });
      rec.activeThemeProposalId = proposalId;
      recordHistory(rec, 'propose_theme', creatorPetId, nowMs, proposalId, title);
    }

    this.exhibits.set(exhibitId, rec);
    return this.mutationResult(rec);
  }

  /** 任一同住成员均可提本周展览主题；仅当 activate=true 时切换当前主题并重置预览待重签。 */
  proposeTheme(
    exhibitId: string,
    actorPetIdRaw: string,
    input: { title: string; note?: string; activate?: boolean },
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    const title = cleanText(input?.title, MAX_LEN.theme);
    if (!title) {
      throw new RoomExhibitError('INVALID_THEME', '主题标题不能为空。', 400);
    }
    const note = cleanText(input?.note, MAX_LEN.note);
    const nowMs = this.now();
    const proposalId = `thm_${randomUUID().slice(0, 8)}`;
    rec.themeProposals.push({
      proposalId,
      proposerPetId: actorPetId,
      title,
      ...(note ? { note } : {}),
      createdAtMs: nowMs,
    });
    recordHistory(rec, 'propose_theme', actorPetId, nowMs, proposalId, title);

    if (input?.activate === true) {
      rec.activeThemeProposalId = proposalId;
      invalidatePreviewForLayoutChange(rec);
      recordHistory(rec, 'select_theme', actorPetId, nowMs, proposalId, title);
    }
    return this.mutationResult(rec);
  }

  /** 切换本周采用主题；布局变化会递增 layoutRev 并要求各物主对新预览重新同意。 */
  selectTheme(exhibitId: string, actorPetIdRaw: string, input: { proposalId: string }): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    const proposalId = cleanText(input?.proposalId, 64);
    const found = rec.themeProposals.find((p) => p.proposalId === proposalId);
    if (!found) {
      throw new RoomExhibitError('THEME_NOT_FOUND', '未找到指定主题提案。', 404);
    }
    if (rec.activeThemeProposalId === proposalId) {
      return this.mutationResult(rec);
    }
    rec.activeThemeProposalId = proposalId;
    invalidatePreviewForLayoutChange(rec);
    recordHistory(rec, 'select_theme', actorPetId, this.now(), proposalId, found.title);
    return this.mutationResult(rec);
  }

  /** 同住成员各挑一件本人拥有且愿意展示的物品；严禁代挑、拿取私有物或占卧室。 */
  selectItem(
    exhibitId: string,
    actorPetIdRaw: string,
    input: {
      itemId: string;
      title?: string;
      ownerPetId?: string;
      willingToDisplay: boolean;
      isPrivate?: boolean;
      allowLabels?: boolean;
      roomZone?: string;
      ownerNote?: string;
    },
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    const itemId = cleanText(input?.itemId, MAX_LEN.itemId);
    if (!itemId) {
      throw new RoomExhibitError('INVALID_ITEM', '物品编号 itemId 不能为空。', 400);
    }
    if (input.ownerPetId !== undefined && cleanText(input.ownerPetId, 80) !== actorPetId) {
      throw new RoomExhibitError('NOT_ITEM_OWNER', '严禁替他人挑物或拿取室友物品。', 403);
    }
    if (input.isPrivate === true) {
      throw new RoomExhibitError('PRIVATE_ITEM_FORBIDDEN', '私有物品不可放入同屋小展览。', 403);
    }
    if (input.willingToDisplay !== true) {
      throw new RoomExhibitError('ITEM_NOT_WILLING_TO_DISPLAY', '必须由本人明确愿意展示（willingToDisplay=true）。', 403);
    }

    let lookupTitle = '';
    if (this.ownershipLookup) {
      const checked = this.ownershipLookup(actorPetId, itemId);
      if (!checked || checked.owned !== true) {
        throw new RoomExhibitError('ITEM_NOT_OWNED', '仅可挑选本人名下拥有的物品，严禁越权拿取他人私有物。', 403);
      }
      if (checked.isPrivate === true) {
        throw new RoomExhibitError('PRIVATE_ITEM_FORBIDDEN', '该物品标记为私有，不可用于展示。', 403);
      }
      lookupTitle = cleanText(checked.title, MAX_LEN.title);
    }

    const title = cleanText(input.title, MAX_LEN.title) || lookupTitle;
    if (!title) {
      throw new RoomExhibitError('INVALID_ITEM', '物品名称 title 不能为空。', 400);
    }
    const roomZone = requireRoomZone(input.roomZone, rec.roomZone);
    const ownerNote = cleanText(input.ownerNote, MAX_LEN.note);

    const takenByOther = rec.items.find((it) => it.itemId === itemId && it.ownerPetId !== actorPetId);
    if (takenByOther) {
      throw new RoomExhibitError('ITEM_ALREADY_EXHIBITED', '该物品已在本次展览中登记，归属不可重复占用。', 409);
    }

    const nowMs = this.now();
    const existingIdx = rec.items.findIndex((it) => it.ownerPetId === actorPetId);
    if (existingIdx >= 0) {
      const prev = rec.items[existingIdx];
      if (prev.itemId !== itemId) {
        rec.labels = rec.labels.filter((lbl) => lbl.itemId !== prev.itemId);
      }
      rec.items.splice(existingIdx, 1);
    }

    rec.items.push({
      itemId,
      ownerPetId: actorPetId,
      title,
      roomZone,
      willingToDisplay: true,
      allowLabels: input.allowLabels !== false,
      ...(ownerNote ? { ownerNote } : {}),
      contentRev: 1,
      decisionSeq: 0,
      revokedPreviewRevs: [],
      retainedShareGuestPetIds: [],
      displayState: 'draft',
      ownerConsent: null,
      selectedAtMs: nowMs,
    });
    invalidatePreviewForLayoutChange(rec);
    recordHistory(rec, 'select_item', actorPetId, nowMs, itemId, title);
    return this.mutationResult(rec);
  }

  /** 物主随时撤回自己的参展物品（不波及其他已获同意物品的展示）。 */
  withdrawItem(
    exhibitId: string,
    actorPetIdRaw: string,
    input: { itemId?: string; ownerPetId?: string; reason?: string } = {},
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    if (input.ownerPetId !== undefined && cleanText(input.ownerPetId, 80) !== actorPetId) {
      throw new RoomExhibitError('NOT_ITEM_OWNER', '仅物主本人可撤回该物品。', 403);
    }
    const targetItemId = cleanText(input.itemId, MAX_LEN.itemId);
    const idx = targetItemId
      ? rec.items.findIndex((it) => it.itemId === targetItemId)
      : rec.items.findIndex((it) => it.ownerPetId === actorPetId);
    if (idx < 0) {
      throw new RoomExhibitError('ITEM_NOT_FOUND', '未找到可撤回的参展物品。', 404);
    }
    const item = rec.items[idx];
    if (item.ownerPetId !== actorPetId) {
      throw new RoomExhibitError('NOT_ITEM_OWNER', '仅物主本人可撤回该物品。', 403);
    }

    const nowMs = this.now();
    rec.items.splice(idx, 1);
    rec.labels = rec.labels.filter((lbl) => lbl.itemId !== item.itemId);
    removeFromPublished(rec, item.itemId, nowMs);
    if (rec.preview) {
      // 保留剩余物品原 slotIndex 不重排；已核准者留在原位，待确认旧预览槽位标 stale 防止越版确认。
      const displayedIds = new Set(rec.published?.items.map((entry) => entry.itemId) ?? []);
      const nextSlots = rec.preview.slots
        .filter((slot) => slot.itemId !== item.itemId)
        .map((slot) => (displayedIds.has(slot.itemId) ? slot : { ...slot, stale: true }));
      rec.preview = nextSlots.length > 0 ? { ...rec.preview, slots: nextSlots } : null;
    }
    rec.layoutRev += 1;
    recomputeStatus(rec);
    recordHistory(rec, 'withdraw_item', actorPetId, nowMs, item.itemId, input.reason);
    return this.mutationResult(rec);
  }

  /** 同住成员替参展物品写展签；每次修改生成新 labelId，须重新生成预览并由物主同意后才对外可见。 */
  writeLabel(
    exhibitId: string,
    actorPetIdRaw: string,
    input: { itemId: string; text: string },
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    const itemId = cleanText(input?.itemId, MAX_LEN.itemId);
    const item = rec.items.find((it) => it.itemId === itemId);
    if (!item) {
      throw new RoomExhibitError('ITEM_NOT_FOUND', '未找到对应的参展物品。', 404);
    }
    if (!item.allowLabels && actorPetId !== item.ownerPetId) {
      throw new RoomExhibitError('LABEL_NOT_ALLOWED', '物主未授权他人为该物品写展签。', 403);
    }
    const text = cleanText(input?.text, MAX_LEN.label);
    if (!text) {
      throw new RoomExhibitError('INVALID_LABEL', '展签内容不能为空。', 400);
    }

    const nowMs = this.now();
    const existingIdx = rec.labels.findIndex((lbl) => lbl.itemId === itemId && lbl.authorPetId === actorPetId);
    const createdAtMs = existingIdx >= 0 ? rec.labels[existingIdx].createdAtMs : nowMs;
    if (existingIdx >= 0) {
      rec.labels.splice(existingIdx, 1);
    }
    // 变更展签内容时铸新 labelId，保证旧 previewRev 的已核准展签快照绝不会被静默篡改。
    const labelId = `lbl_${randomUUID().slice(0, 8)}`;
    rec.labels.push({
      labelId,
      itemId,
      itemOwnerPetId: item.ownerPetId,
      authorPetId: actorPetId,
      text,
      createdAtMs,
      updatedAtMs: nowMs,
    });
    item.contentRev += 1;
    // 改签无条件令当前预览对应槽位标 stale（与 Hub B5 fcf7c27 对齐），旧已发布快照保持不变绝不泄漏新文案。
    if (rec.preview) {
      rec.preview = {
        ...rec.preview,
        slots: rec.preview.slots.map((slot) => (slot.itemId === itemId ? { ...slot, stale: true } : slot)),
      };
    }
    recordHistory(rec, 'write_label', actorPetId, nowMs, itemId, text);
    return this.mutationResult(rec);
  }

  /** 生成布局预览；生成后所有物品回到草稿待物主本人对最新 previewRev 显式同意。 */
  generatePreview(
    exhibitId: string,
    actorPetIdRaw: string,
    input: { orderedItemIds?: string[]; roomZone?: string; cornerLabel?: string } = {},
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    const theme = rec.themeProposals.find((p) => p.proposalId === rec.activeThemeProposalId);
    if (!theme) {
      throw new RoomExhibitError('NO_ACTIVE_THEME', '请先提出并选定本周展览主题后再生成预览。', 409);
    }
    if (rec.items.length === 0) {
      throw new RoomExhibitError('NO_ITEMS_SELECTED', '尚未有参展物品，无法生成布局预览。', 409);
    }

    const roomZone = requireRoomZone(input.roomZone, rec.roomZone);
    const cornerLabel = cleanText(input.cornerLabel, MAX_LEN.corner) || rec.cornerLabel;
    const itemById = new Map(rec.items.map((it) => [it.itemId, it]));
    const ordered: RoomExhibitItem[] = [];
    const seen = new Set<string>();

    if (input.orderedItemIds !== undefined) {
      if (!Array.isArray(input.orderedItemIds)) {
        throw new RoomExhibitError('INVALID_LAYOUT_ORDER', 'orderedItemIds 必须为物品编号数组。', 400);
      }
      for (const rawId of input.orderedItemIds) {
        const id = cleanText(rawId, MAX_LEN.itemId);
        const found = itemById.get(id);
        if (!found) {
          throw new RoomExhibitError('INVALID_LAYOUT_ORDER', `布局中存在未知物品编号：${id}`, 400);
        }
        if (seen.has(id)) continue;
        seen.add(id);
        ordered.push(found);
      }
    }
    for (const item of rec.items) {
      if (!seen.has(item.itemId)) ordered.push(item);
    }

    const nowMs = this.now();
    rec.roomZone = roomZone;
    rec.cornerLabel = cornerLabel;
    rec.layoutRev += 1;
    const slots: RoomExhibitPreviewSlot[] = ordered.map((item, slotIndex) => ({
      slotIndex,
      itemId: item.itemId,
      ownerPetId: item.ownerPetId,
      title: item.title,
      roomZone: item.roomZone,
      ...(item.ownerNote ? { ownerNote: item.ownerNote } : {}),
      contentRev: item.contentRev,
      labels: rec.labels
        .filter((lbl) => lbl.itemId === item.itemId)
        .map((lbl) => ({ labelId: lbl.labelId, authorPetId: lbl.authorPetId, text: lbl.text })),
    }));
    rec.preview = {
      previewRev: rec.layoutRev,
      roomZone,
      cornerLabel,
      theme: {
        proposalId: theme.proposalId,
        title: theme.title,
        proposerPetId: theme.proposerPetId,
        ...(theme.note ? { note: theme.note } : {}),
      },
      slots,
      createdByPetId: actorPetId,
      createdAtMs: nowMs,
    };
    rec.published = null;
    for (const item of rec.items) {
      item.displayState = 'draft';
      item.ownerConsent = null;
    }
    recomputeStatus(rec);
    recordHistory(rec, 'generate_preview', actorPetId, nowMs, `rev:${rec.preview.previewRev}`);
    return this.mutationResult(rec);
  }

  /** 物主本人对指定 previewRev 显式同意或否决展示；正反均校验版本，撤展后旧同意不可重放恢复。 */
  consentItemDisplay(
    exhibitId: string,
    actorPetIdRaw: string,
    input: {
      itemId: string;
      expectedPreviewRev: number;
      consent: boolean;
      expectedDecisionSeq?: number;
      guestPetIds?: string[];
    },
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    const itemId = cleanText(input?.itemId, MAX_LEN.itemId);
    const item = rec.items.find((it) => it.itemId === itemId);
    if (!item) {
      throw new RoomExhibitError('ITEM_NOT_FOUND', '未找到对应的参展物品。', 404);
    }
    if (item.ownerPetId !== actorPetId) {
      throw new RoomExhibitError('CANNOT_CONSENT_FOR_OTHER', '必须由物主本人显式同意后才可进入展示态，严禁代他人同意。', 403);
    }
    if (typeof input.consent !== 'boolean') {
      throw new RoomExhibitError('INVALID_CONSENT', 'consent 必须为布尔值 true 或 false。', 400);
    }
    if (!rec.preview) {
      throw new RoomExhibitError('PREVIEW_REQUIRED', '请先生成布局预览后再确认展示。', 409);
    }
    // 正反答复一律先校验 previewRev，防止旧版否决撤掉新版已同意展品。
    if (!Number.isInteger(input.expectedPreviewRev) || input.expectedPreviewRev !== rec.preview.previewRev) {
      throw new RoomExhibitError('STALE_PREVIEW_REVISION', '布局预览已更新，请重新查看最新预览后再确认。', 409);
    }
    if (input.expectedDecisionSeq !== undefined) {
      if (!Number.isInteger(input.expectedDecisionSeq) || input.expectedDecisionSeq !== item.decisionSeq) {
        throw new RoomExhibitError('STALE_DECISION_SEQ', '该物品的确认状态已变更，请刷新后基于最新状态再决定。', 409);
      }
    }
    if (input.consent === false) {
      return this.applyRevokeDisplay(rec, item, actorPetId, rec.preview.previewRev);
    }

    const slot = rec.preview.slots.find((s) => s.itemId === item.itemId && s.ownerPetId === actorPetId);
    if (!slot) {
      throw new RoomExhibitError('ITEM_NOT_IN_PREVIEW', '该物品不在当前预览中，请重新生成预览。', 409);
    }
    if (slot.stale) {
      throw new RoomExhibitError('STALE_PREVIEW_REVISION', '布局或展签已变动，请重新生成预览并核对后再确认。', 409);
    }
    if (slot.contentRev !== item.contentRev || !slotLabelsMatchCurrent(rec, slot)) {
      throw new RoomExhibitError('STALE_PREVIEW_REVISION', '展签内容已更新，请重新生成预览并核对现稿后再确认。', 409);
    }
    if (item.revokedPreviewRevs.includes(rec.preview.previewRev) && input.expectedDecisionSeq !== item.decisionSeq) {
      throw new RoomExhibitError(
        'CONSENT_REVOKED_FOR_PREVIEW',
        '该物品在本预览版本下已撤展，旧同意不可重放恢复；请重新生成预览或基于最新决定序号重新确认。',
        409,
      );
    }

    let approvedGuestPetIds: string[];
    if (input.guestPetIds !== undefined) {
      if (!Array.isArray(input.guestPetIds)) {
        throw new RoomExhibitError('INVALID_GUEST_LIST', 'guestPetIds 必须为外客 petId 数组。', 400);
      }
      const requested = [...new Set(input.guestPetIds.map((id) => requirePetId(id, 'guestPetIds')))];
      if (requested.some((id) => rec.residentPetIds.includes(id))) {
        throw new RoomExhibitError('RESIDENT_ALREADY_MEMBER', '同住成员无需作为外客授权。', 400);
      }
      if (requested.some((id) => !rec.shareState.invitedGuestPetIds.includes(id))) {
        throw new RoomExhibitError('GUEST_NOT_INVITED', '仅可授权给当前受邀名单内的外客。', 400);
      }
      approvedGuestPetIds = requested;
    } else {
      const invitedSet = new Set(rec.shareState.invitedGuestPetIds);
      approvedGuestPetIds = item.retainedShareGuestPetIds.filter((id) => invitedSet.has(id));
    }

    if (isItemCurrentlyDisplayed(item, rec.published) && input.guestPetIds === undefined) {
      return this.mutationResult(rec);
    }

    const nowMs = this.now();
    item.decisionSeq += 1;
    item.retainedShareGuestPetIds = [...approvedGuestPetIds];
    item.displayState = 'displayed';
    item.ownerConsent = {
      previewRev: rec.preview.previewRev,
      decisionSeq: item.decisionSeq,
      consentedAtMs: nowMs,
      consentedByPetId: actorPetId,
      consentedLabelIds: slot.labels.map((lbl) => lbl.labelId),
      approvedGuestPetIds: [...approvedGuestPetIds],
    };

    const publishedEntry: RoomExhibitPublishedItem = {
      slotIndex: slot.slotIndex,
      itemId: slot.itemId,
      ownerPetId: slot.ownerPetId,
      title: slot.title,
      roomZone: slot.roomZone,
      ...(slot.ownerNote ? { ownerNote: slot.ownerNote } : {}),
      ownershipNotice: '归原主所有',
      previewRev: rec.preview.previewRev,
      decisionSeq: item.decisionSeq,
      labels: slot.labels.map((lbl) => ({ ...lbl })),
      allowedGuestPetIds: [...approvedGuestPetIds],
    };
    const prevItems = rec.published && rec.published.previewRev === rec.preview.previewRev
      ? rec.published.items.filter((entry) => entry.itemId !== item.itemId)
      : [];
    const nextItems = [...prevItems, publishedEntry].sort((a, b) => a.slotIndex - b.slotIndex);
    rec.published = {
      previewRev: rec.preview.previewRev,
      roomZone: rec.preview.roomZone,
      cornerLabel: rec.preview.cornerLabel,
      theme: {
        title: rec.preview.theme.title,
        ...(rec.preview.theme.note ? { note: rec.preview.theme.note } : {}),
      },
      items: nextItems,
      updatedAtMs: nowMs,
    };
    recomputeStatus(rec);
    recordHistory(rec, 'consent_display', actorPetId, nowMs, itemId, `rev:${rec.preview.previewRev}`);
    return this.mutationResult(rec);
  }

  private applyRevokeDisplay(
    rec: RoomExhibitRecord,
    item: RoomExhibitItem,
    actorPetId: string,
    previewRevForBlock?: number,
    reason?: string,
  ): RoomExhibitMutationResult {
    const nowMs = this.now();
    const alreadyRevokedForRev = previewRevForBlock === undefined || item.revokedPreviewRevs.includes(previewRevForBlock);
    if (item.displayState === 'draft' && item.ownerConsent === null && alreadyRevokedForRev) {
      return this.mutationResult(rec);
    }
    if (previewRevForBlock !== undefined && !item.revokedPreviewRevs.includes(previewRevForBlock)) {
      item.revokedPreviewRevs.push(previewRevForBlock);
    }
    item.decisionSeq += 1;
    item.displayState = 'draft';
    item.ownerConsent = null;
    item.retainedShareGuestPetIds = [];
    removeFromPublished(rec, item.itemId, nowMs);
    recomputeStatus(rec);
    recordHistory(rec, 'revoke_display', actorPetId, nowMs, item.itemId, reason);
    return this.mutationResult(rec);
  }

  /** 物主本人主动撤展（始终可用，不依赖预览版本；保留本地物品记录，外客立即不可见）。 */
  revokeItemDisplay(
    exhibitId: string,
    actorPetIdRaw: string,
    input: { itemId: string; reason?: string },
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    const itemId = cleanText(input?.itemId, MAX_LEN.itemId);
    const item = rec.items.find((it) => it.itemId === itemId);
    if (!item) {
      throw new RoomExhibitError('ITEM_NOT_FOUND', '未找到对应的参展物品。', 404);
    }
    if (item.ownerPetId !== actorPetId) {
      throw new RoomExhibitError('CANNOT_CONSENT_FOR_OTHER', '仅物主本人可撤展该物品。', 403);
    }
    return this.applyRevokeDisplay(rec, item, actorPetId, rec.preview?.previewRev, input.reason);
  }

  /** 向指定非同住朋友发起/扩展分享；仅自动授权发起者本人已展示物品，其余物主须另行明确同意。 */
  shareExhibit(
    exhibitId: string,
    actorPetIdRaw: string,
    input: { guestPetIds: string[] },
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    if (!Array.isArray(input?.guestPetIds) || input.guestPetIds.length === 0) {
      throw new RoomExhibitError('INVALID_GUEST_LIST', '请至少指定一位受邀的非同住朋友 petId。', 400);
    }
    const guests = [...new Set(input.guestPetIds.map((id) => requirePetId(id, 'guestPetIds')))];
    if (guests.some((id) => rec.residentPetIds.includes(id))) {
      throw new RoomExhibitError('RESIDENT_ALREADY_MEMBER', '同住成员无需作为外客邀请。', 400);
    }
    const hasDisplayed = rec.items.some((item) => isItemCurrentlyDisplayed(item, rec.published));
    if (!hasDisplayed) {
      throw new RoomExhibitError('NO_DISPLAYED_ITEMS', '尚无经物主同意展示的物品，不可对外分享草稿。', 409);
    }

    const nowMs = this.now();
    const merged = [...new Set([...rec.shareState.invitedGuestPetIds, ...guests])];
    rec.shareState = {
      shared: true,
      shareRev: rec.shareState.shareRev + 1,
      invitedGuestPetIds: merged,
      updatedAtMs: nowMs,
    };
    // 发起分享者本人名下已展示物品视为本人授权本次入列外客；其他物主物品绝不连带放行。
    const ownItem = rec.items.find((it) => it.ownerPetId === actorPetId && isItemCurrentlyDisplayed(it, rec.published));
    if (ownItem && ownItem.ownerConsent) {
      const nextApproved = [...new Set([...ownItem.ownerConsent.approvedGuestPetIds, ...guests])];
      ownItem.ownerConsent.approvedGuestPetIds = nextApproved;
      ownItem.retainedShareGuestPetIds = [...nextApproved];
      if (rec.published) {
        const pubItem = rec.published.items.find((entry) => entry.itemId === ownItem.itemId);
        if (pubItem) pubItem.allowedGuestPetIds = [...nextApproved];
        rec.published.updatedAtMs = nowMs;
      }
    }
    recordHistory(rec, 'share_exhibit', actorPetId, nowMs, `shareRev:${rec.shareState.shareRev}`);
    return this.mutationResult(rec);
  }

  /** 物主本人显式同意新增受邀外客查看自己已展示物品（不影响其他物主或其他已批外客）。 */
  approveShareGuests(
    exhibitId: string,
    actorPetIdRaw: string,
    input: { itemId?: string; guestPetIds: string[]; expectedShareRev?: number },
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    const targetItemId = cleanText(input?.itemId, MAX_LEN.itemId);
    const item = targetItemId
      ? rec.items.find((it) => it.itemId === targetItemId)
      : rec.items.find((it) => it.ownerPetId === actorPetId);
    if (!item) {
      throw new RoomExhibitError('ITEM_NOT_FOUND', '未找到对应的参展物品。', 404);
    }
    if (item.ownerPetId !== actorPetId) {
      throw new RoomExhibitError('CANNOT_CONSENT_FOR_OTHER', '扩大可见范围须由物主本人明确同意，严禁代他人放行。', 403);
    }
    if (!isItemCurrentlyDisplayed(item, rec.published) || !item.ownerConsent || !rec.published) {
      throw new RoomExhibitError('ITEM_NOT_DISPLAYED', '该物品尚未进入展示态，不可对外授权查看。', 409);
    }
    if (input.expectedShareRev !== undefined && (!Number.isInteger(input.expectedShareRev) || input.expectedShareRev !== rec.shareState.shareRev)) {
      throw new RoomExhibitError('STALE_SHARE_REVISION', '受邀名单已更新，请刷新后基于最新分享版本确认。', 409);
    }
    if (!Array.isArray(input.guestPetIds) || input.guestPetIds.length === 0) {
      throw new RoomExhibitError('INVALID_GUEST_LIST', '请至少指定一位受邀外客 petId。', 400);
    }
    const guests = [...new Set(input.guestPetIds.map((id) => requirePetId(id, 'guestPetIds')))];
    if (guests.some((id) => rec.residentPetIds.includes(id))) {
      throw new RoomExhibitError('RESIDENT_ALREADY_MEMBER', '同住成员无需作为外客授权。', 400);
    }
    if (guests.some((id) => !rec.shareState.invitedGuestPetIds.includes(id))) {
      throw new RoomExhibitError('GUEST_NOT_INVITED', '仅可授权给当前受邀名单内的外客。', 400);
    }

    const nowMs = this.now();
    const nextApproved = [...new Set([...item.ownerConsent.approvedGuestPetIds, ...guests])];
    item.ownerConsent.approvedGuestPetIds = nextApproved;
    item.retainedShareGuestPetIds = [...nextApproved];
    const pubItem = rec.published.items.find((entry) => entry.itemId === item.itemId);
    if (pubItem) pubItem.allowedGuestPetIds = [...nextApproved];
    rec.published.updatedAtMs = nowMs;
    // 与 Hub B5 fcf7c27 对齐：放行外客后递增 shareRev，便于并发冲突检测。
    rec.shareState = {
      ...rec.shareState,
      shareRev: rec.shareState.shareRev + 1,
      updatedAtMs: nowMs,
    };
    recordHistory(rec, 'approve_share_guests', actorPetId, nowMs, item.itemId, guests.join(','));
    return this.mutationResult(rec);
  }

  /** 撤回指定外客或全部外客的分享权限；同步清除该外客在所有物品上的旧授权，本地记录保持完整。 */
  revokeShare(
    exhibitId: string,
    actorPetIdRaw: string,
    input: { guestPetId?: string; reason?: string } = {},
  ): RoomExhibitMutationResult {
    const { rec, actorPetId } = this.getResidentAuthorized(exhibitId, actorPetIdRaw);
    const nowMs = this.now();
    if (input.guestPetId !== undefined && input.guestPetId !== '') {
      const target = requirePetId(input.guestPetId, 'guestPetId');
      const nextGuests = rec.shareState.invitedGuestPetIds.filter((id) => id !== target);
      if (nextGuests.length === rec.shareState.invitedGuestPetIds.length) {
        return this.mutationResult(rec);
      }
      for (const item of rec.items) {
        item.retainedShareGuestPetIds = item.retainedShareGuestPetIds.filter((id) => id !== target);
        if (item.ownerConsent) {
          item.ownerConsent.approvedGuestPetIds = item.ownerConsent.approvedGuestPetIds.filter((id) => id !== target);
        }
      }
      if (rec.published) {
        for (const pubItem of rec.published.items) {
          pubItem.allowedGuestPetIds = pubItem.allowedGuestPetIds.filter((id) => id !== target);
        }
        rec.published.updatedAtMs = nowMs;
      }
      rec.shareState = {
        shared: nextGuests.length > 0,
        shareRev: rec.shareState.shareRev + 1,
        invitedGuestPetIds: nextGuests,
        updatedAtMs: nowMs,
      };
      recordHistory(rec, 'revoke_share', actorPetId, nowMs, target, input.reason);
      return this.mutationResult(rec);
    }
    if (!rec.shareState.shared && rec.shareState.invitedGuestPetIds.length === 0) {
      return this.mutationResult(rec);
    }
    for (const item of rec.items) {
      item.retainedShareGuestPetIds = [];
      if (item.ownerConsent) {
        item.ownerConsent.approvedGuestPetIds = [];
      }
    }
    if (rec.published) {
      for (const pubItem of rec.published.items) {
        pubItem.allowedGuestPetIds = [];
      }
      rec.published.updatedAtMs = nowMs;
    }
    rec.shareState = {
      shared: false,
      shareRev: rec.shareState.shareRev + 1,
      invitedGuestPetIds: [],
      updatedAtMs: nowMs,
    };
    recordHistory(rec, 'revoke_share', actorPetId, nowMs, 'all', input.reason);
    return this.mutationResult(rec);
  }

  /** 按查看者身份投影展页：同住看本地完整视图，受邀外客仅看本人已获物主授权的已发布只读展页，其余 404。 */
  getExhibitView(exhibitId: string, viewerPetIdRaw: string): RoomExhibitResidentView | RoomExhibitGuestView {
    const rec = this.exhibits.get(cleanText(exhibitId, 80));
    const viewerPetId = requirePetId(viewerPetIdRaw, 'viewerPetId');
    if (!rec) {
      throw new RoomExhibitError('EXHIBIT_NOT_FOUND', '未找到可查看的同屋小展览。', 404);
    }
    if (rec.residentPetIds.includes(viewerPetId)) {
      return toResidentView(rec);
    }
    if (rec.shareState.shared && rec.shareState.invitedGuestPetIds.includes(viewerPetId)) {
      return toGuestView(rec, viewerPetId);
    }
    throw new RoomExhibitError('EXHIBIT_NOT_FOUND', '未找到可查看的同屋小展览。', 404);
  }
}
