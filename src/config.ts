import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { WorldSection } from 'cortico/world.ts';
import type { DuoMode, WakeTier } from './protocol.ts';

export const DUO_WORLD_ID = 'duo';

/** 设置页 x-options 选项表（配置仍存原始字符串，enum 校验保留）。 */
export function duoConfigOptions(kind: string, language?: string): Array<{ value: string; label: string }> {
  const isZh = !language || language.startsWith('zh');
  if (kind === `${DUO_WORLD_ID}.mode`) {
    return [
      { value: 'local', label: isZh ? '本机同台电脑联机' : 'Local (same computer)' },
      { value: 'lounge', label: isZh ? '仅本机客厅（新住户，不进入双人房）' : 'Local lounge only (no pair room)' },
      { value: 'cloud', label: isZh ? '云端跨电脑房间' : 'Cloud room (across computers)' },
    ];
  }
  if (kind === `${DUO_WORLD_ID}.wakeTier`) {
    return [
      { value: 'full', label: isZh ? '即时对聊' : 'Instant chat' },
      { value: 'digest', label: isZh ? '搭车顺口提（省流）' : 'Piggyback mention (low cost)' },
      { value: 'quiet', label: isZh ? '仅存信箱' : 'Inbox only' },
      { value: 'off', label: isZh ? '暂停接收' : 'Paused' },
    ];
  }
  return [];
}

export const DEFAULT_CLOUD_HUB_URL = 'https://hub.cooppetsjourney.top';

export function normalizeDuoMode(v: unknown): DuoMode | null {
  // Only a missing legacy field defaults to the pair. Never register a typo.
  if (v === undefined) return 'local';
  return v === 'local' || v === 'cloud' || v === 'lounge' ? v : null;
}

export function normCloudHubUrl(raw: unknown): string {
  const txt = typeof raw === 'string' ? raw.trim() : '';
  if (!txt) return '';
  try {
    const u = new URL(txt);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password) return '';
    const host = u.hostname.toLowerCase();
    if (!host) return '';
    if (host.startsWith('169.254.') || host.startsWith('fe80:') || host.startsWith('[fe80:')) return '';
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
    if (u.protocol === 'http:' && !isLoopback) return '';
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export interface DuoConfigSection extends WorldSection {
  /** 同居联机模式：local（原双人房，可另开客厅）、lounge（仅客厅）或 cloud（云端跨电脑房间）。 */
  mode: DuoMode;
  /** 云端联机 Hub 地址（默认 https://hub.cooppetsjourney.top）。 */
  cloudHubUrl: string;
  /** 云端同居房间邀请码（8 位字母数字，房主建房生成、室友填入加入）。 */
  cloudRoomCode: string;
  /** 本机轻量 Hub 数据与锁目录（两只桌宠填同一个本地目录）。 */
  hubDir: string;
  /** 本宠唯一标识（如 pet-a 或 pet-b；留空时按实例目录自动推导）。 */
  petId: string;
  /** 本宠展示名（默认读取宿主 botName）。 */
  petName: string;
  /** 默认唤醒档位：full / digest / quiet / off。 */
  wakeTier: WakeTier;
  /** 连麦最大轮次硬上限（默认 4，范围 2-8）。 */
  maxBurstTurns: number;
  /** 连麦熔断后的同主题冷却分钟数（默认 12，范围 5-30）。 */
  burstCooldownMin: number;
  /** 单宠每日互聊推送上限（默认 40，范围 5-200）。 */
  dailyChatCap: number;
  /** TTS 播报防抢麦最大等待秒数（默认 12，范围 3-25）。 */
  ttsMutexMaxSec: number;
  /** 共享生活与旅行合写日记是否纳入上下文感知。 */
  shareLifeAndJourney: boolean;
}

export function defaultDuoHubDir(): string {
  return join(homedir(), '.coopanion-duo');
}

export const DUO_DEFAULTS = (): DuoConfigSection => ({
  enabled: false,
  mode: 'local',
  cloudHubUrl: DEFAULT_CLOUD_HUB_URL,
  cloudRoomCode: '',
  hubDir: defaultDuoHubDir(),
  petId: '',
  petName: '',
  wakeTier: 'digest',
  maxBurstTurns: 4,
  burstCooldownMin: 12,
  dailyChatCap: 40,
  ttsMutexMaxSec: 12,
  shareLifeAndJourney: true,
});

/** 生成设置页配置分组；所有属性键必须带完整的 worlds.duo. 前缀。 */
export function duoConfigGroups(language?: string): ConfigGroup[] {
  const isZh = !language || language.startsWith('zh');
  return [
    {
      id: `${DUO_WORLD_ID}.main`,
      owner: `world:${DUO_WORLD_ID}`,
      schema: {
        type: 'object',
        title: isZh ? '多宠同居' : 'Multi-Companion Home',
        description: isZh
          ? '多开体检提示：同台电脑双开且两只桌宠均开启『拾光手账』时，建议将两边的夜间整理时间（dreamerHour）错开 1 小时（如 2 点与 3 点），避免同一时刻并发整理争抢模型额度。'
          : 'Multi-instance tip: when two companions on one PC both enable Keepsake Memory, stagger their nightly dreamerHour by one hour (e.g. 2 and 3) to avoid concurrent model usage.',
        properties: {
          [`worlds.${DUO_WORLD_ID}.mode`]: {
            type: 'string',
            enum: ['local', 'lounge', 'cloud'],
            'x-options': `${DUO_WORLD_ID}.mode`,
            title: isZh ? '联机模式' : 'Connection Mode',
            description: isZh
              ? '新住户先选「仅本机客厅」再启用。原两位保留本机双人房（默认），可另开三人客厅。云端仅双人。回退旧版前请先退出客厅，新住户还需停用扩展。'
              : 'Select lounge only before enabling a new instance. Keep local for an existing pair. Cloud is for two only. Leave the lounge before downgrading and disable the extension on the third instance.',
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.cloudHubUrl`]: {
            type: 'string',
            title: isZh ? '云端 Hub 地址' : 'Cloud Hub URL',
            description: isZh
              ? `云端同居总服地址（默认 ${DEFAULT_CLOUD_HUB_URL}，仅 cloud 模式使用）。`
              : `Coopanion Hub base URL used in cloud mode (default ${DEFAULT_CLOUD_HUB_URL}).`,
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.cloudRoomCode`]: {
            type: 'string',
            title: isZh ? '云端房间邀请码' : 'Cloud Room Invite Code',
            description: isZh
              ? '8 位字母数字邀请码（cloud 模式下也可直接在「多宠同居」面板一键建房/输入加入）。'
              : '8-char invite code for cloud mode (can also create/join directly in Duo panel).',
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.hubDir`]: {
            type: 'string',
            title: isZh ? '本机联机 Hub 目录' : 'Local Hub Directory',
            description: isZh
              ? '原双人房的本机共享目录（默认 ~/.coopanion-duo）。仅客厅模式不使用此项。不可指向 Coopanion 安装目录。'
              : 'Original pair directory only. Not used in lounge-only mode.',
            'x-path': { kind: 'directory' },
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.petId`]: {
            type: 'string',
            title: isZh ? '本宠标识（petId）' : 'Pet ID',
            description: isZh
              ? '本实例在双宠中的唯一英文标识（如 pet-a 或 pet-b）；留空时按数据目录自动生成。'
              : 'Unique identifier for this companion instance (e.g. pet-a or pet-b).',
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.petName`]: {
            type: 'string',
            title: isZh ? '显示昵称' : 'Display Nickname',
            description: isZh
              ? '室友与面板看到的昵称；留空时直接使用当前桌宠名称。'
              : 'Nickname shown to the roommate and panel; defaults to companion botName.',
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.wakeTier`]: {
            type: 'string',
            enum: ['full', 'digest', 'quiet', 'off'],
            'x-options': `${DUO_WORLD_ID}.wakeTier`,
            title: isZh ? '唤醒档位' : 'Wake Tier',
            description: isZh
              ? '即时对聊可能消耗模型额度，桌宠可选择不答。双人房默认搭车，客厅另需双方在面板开启定向对聊。仅存信箱或暂停均不触发对聊。'
              : 'Instant chat can use model credits. Replies are optional. Default pair delivery is piggyback. Lounge chat also needs both seats to opt in. Quiet and off do not wake.',
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.maxBurstTurns`]: {
            type: 'integer',
            minimum: 2,
            maximum: 8,
            title: isZh ? '连麦熔断轮数上限' : 'Max Burst Turns',
            description: isZh
              ? '同一段连续互动达到该轮数后强制停火归档（默认 4 轮），防止无限互聊循环。'
              : 'Hard turn limit for a single banter burst (default 4).',
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.burstCooldownMin`]: {
            type: 'integer',
            minimum: 5,
            maximum: 30,
            title: isZh ? '熔断冷静期（分钟）' : 'Burst Cooldown (Minutes)',
            description: isZh
              ? '达到连麦轮数上限后同主题冷却分钟数（默认 12 分钟），仅人类发言或新里程碑可重置。'
              : 'Cooldown minutes after burst cap (default 12).',
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.dailyChatCap`]: {
            type: 'integer',
            minimum: 5,
            maximum: 200,
            title: isZh ? '单日互聊推送上限' : 'Daily Chat Cap',
            description: isZh
              ? '单只桌宠每天最多触发的互聊唤醒次数（默认 40），超出自动降为 quiet 归档。'
              : 'Daily push limit per pet before auto-downgrading to quiet (default 40).',
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.ttsMutexMaxSec`]: {
            type: 'integer',
            minimum: 3,
            maximum: 25,
            title: isZh ? '语音防抢麦最长等待（秒）' : 'TTS Mutex Max Wait (s)',
            description: isZh
              ? '检测到室友正在语音播报时，下行消息延迟投递的最长等待秒数（默认 12 秒）。'
              : 'Maximum seconds to wait while roommate TTS is speaking (default 12s).',
            'x-hot': true,
          },
          [`worlds.${DUO_WORLD_ID}.shareLifeAndJourney`]: {
            type: 'boolean',
            title: isZh ? '联动模拟鱼生与环游世界投影' : 'Mirror Life & Journey Projections',
            description: isZh
              ? '开启后只读镜像本实例 life-public.json 与 journey-public.json 到 Hub。'
              : 'Read-only mirror local life-public.json and journey-public.json.',
            'x-hot': true,
          },
        },
      },
    },
  ];
}
