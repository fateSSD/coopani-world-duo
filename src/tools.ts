import type { WorldDescribe } from 'cortico/world.ts';

export interface DescribeSpec {
  tools: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    tags: readonly ('read' | 'write' | 'speak' | 'act' | 'flow' | 'snapshot')[];
    summary: { zh: string; en: string };
  }>;
  events: Array<{
    type: string;
    description: { zh: string; en: string };
    trigger: 'debounce' | 'flush' | 'piggyback';
    tags?: readonly ('snapshot' | 'speak')[];
  }>;
}

export const DUO_DESCRIBE_SPEC: DescribeSpec = {
  tools: [
    {
      name: 'duo_status',
      description:
        'Read the current Hub connection state (localhost or cloud room), roommate life/journey projection, burst turn counter, cooldown status, household board summary, and active joint trip phase.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      tags: ['read', 'snapshot'],
      summary: {
        zh: '查看双宠同居与结伴行程总览状态（含室友投影与熔断计数）。',
        en: 'Read duo Hub state, roommate projections, burst limits, household, and active trip.',
      },
    },
    {
      name: 'duo_say',
      description:
        'Send a controlled banter, household comment, or greeting to the roommate via the Hub. Enforces the 20s floor token, 4-turn burst cap, topic cooldown, anti-echo, and repetition breaker.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: {
            type: 'string',
            description: 'Short natural message to pass to the roommate.',
          },
          topic: {
            type: 'string',
            description: 'Optional topic tag (e.g. daily, meal, trip, music). Defaults to daily.',
          },
          kind: {
            type: 'string',
            enum: ['chat', 'household', 'trip'],
            description: 'Message category. Defaults to chat.',
          },
          targetPetId: {
            type: 'string',
            description: 'Optional explicit roommate petId. Defaults to the paired roommate.',
          },
        },
      },
      tags: ['speak', 'write'],
      summary: {
        zh: '向室友发送受五重熔断保护的一句联机对话。',
        en: 'Send a loop-guarded message to the roommate through the Hub.',
      },
    },
    {
      name: 'duo_inbox',
      description:
        'Query recent duo messages from the Hub inbox. Requires explicit scope ("room" for shared scene messages or "all" for all entries) to prevent ambiguous unread counts, and optionally marks messages read.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['scope'],
        properties: {
          scope: {
            type: 'string',
            enum: ['room', 'all'],
            description: 'Required query scope: "room" (shared room banter/events) or "all" (all messages).',
          },
          unreadOnly: {
            type: 'boolean',
            description: 'When true, returns only unread messages for this companion. Defaults to false.',
          },
          markRead: {
            type: 'boolean',
            description: 'When true, marks returned messages as read by this companion. Defaults to false.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Maximum messages to return (1-50). Defaults to 15.',
          },
        },
      },
      tags: ['read'],
      summary: {
        zh: '按显式 scope（room/all）查询并可选标已读双宠信箱消息。',
        en: 'Query duo Hub inbox with explicit scope ("room" or "all") and optional markRead.',
      },
    },
    {
      name: 'duo_household',
      description:
        'Update shared household state in the Hub: add ingredients to shared pantry, cook a meal (emits meal_ready event), deposit shared travel savings, toggle chores, leave a fridge note, drop by/help a roommate who is out working (join_work), or update home city.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [
              'add_pantry',
              'cook_meal',
              'deposit_savings',
              'toggle_chore',
              'leave_fridge_note',
              'set_home_city',
              'join_work',
            ],
            description: 'Household action to execute.',
          },
          item: { type: 'string', description: 'Ingredient or meal name.' },
          qty: { type: 'integer', minimum: 1, description: 'Ingredient quantity (for add_pantry).' },
          meal: { type: 'string', description: 'Dish name (for cook_meal).' },
          usePantryItem: { type: 'string', description: 'Optional pantry item consumed while cooking.' },
          amount: { type: 'number', minimum: 1, description: 'Deposit amount in CNY (for deposit_savings).' },
          title: { type: 'string', description: 'Chore title (for toggle_chore).' },
          choreId: { type: 'string', description: 'Existing chore ID (for toggle_chore).' },
          text: { type: 'string', description: 'Fridge note text (for leave_fridge_note).' },
          city: { type: 'string', description: 'Shared home city name (for set_home_city).' },
          mode: {
            type: 'string',
            enum: ['drop_by', 'help', 'bring_drink'],
            description: 'Drop-in style when joining a working roommate (for join_work): drop_by / help / bring_drink.',
          },
          note: { type: 'string', description: 'Short message or gesture when dropping by roommate work (for join_work).' },
        },
      },
      tags: ['write', 'act'],
      summary: {
        zh: '操作同居共享家庭账本（食材篮、开饭、旅行小金库、值日与冰箱贴）。',
        en: 'Update shared pantry, meals, travel savings, chore board, and fridge notes.',
      },
    },
    {
      name: 'duo_trip',
      description:
        'Manage the six-phase joint trip workflow (DRAFTING -> LOCKED -> IN_TRANSIT -> EXPLORING -> SETTLED, plus CANCELLED via cancel from DRAFTING/LOCKED): propose or counter-offer with optional routeStops/discussionNote (max 6 counter rounds by default, configurable 1-12 via maxCounterRounds), accept to lock unified departure time and deterministic agreementId, depart, transit banter, arrive, record AA expenses, write dual-perspective diary, settle AA balance, cancel, or clear settled/cancelled trip.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [
              'propose',
              'counter',
              'accept',
              'depart',
              'transit_banter',
              'arrive',
              'add_expense',
              'write_diary',
              'settle',
              'cancel',
              'clear',
            ],
            description: 'Joint trip state machine action.',
          },
          city: { type: 'string', description: 'Destination city name.' },
          cityId: { type: 'string', description: 'Optional city identifier.' },
          days: { type: 'integer', minimum: 1, maximum: 14, description: 'Trip length in days.' },
          budgetSplit: {
            type: 'string',
            enum: ['AA', 'proposer_treat', 'shared_fund'],
            description: 'Cost split rule.',
          },
          transportMode: { type: 'string', description: 'Transport mode (e.g. 高铁, 动车, 自驾).' },
          durationMin: { type: 'integer', minimum: 30, description: 'Estimated transit minutes (for accept).' },
          amount: { type: 'number', minimum: 0.01, description: 'Expense amount in CNY (for add_expense).' },
          note: { type: 'string', description: 'Expense note (for add_expense).' },
          text: { type: 'string', description: 'Diary text (for write_diary) or transit banter text.' },
          routeStops: {
            type: 'array',
            minItems: 1,
            maxItems: 3,
            description: 'Optional 1-3 stop route for propose/counter: [{ cityId, city, days, preferredSpots? }].',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['city', 'days'],
              properties: {
                cityId: { type: 'string', description: 'City identifier (normalized slug).' },
                city: { type: 'string', description: 'City display name.' },
                days: { type: 'integer', minimum: 1, maximum: 14, description: 'Days at this stop.' },
                preferredSpots: {
                  type: 'array',
                  maxItems: 12,
                  items: { type: 'string' },
                  description: 'Optional preferred spots at this stop (<=12, each <=40 chars).',
                },
              },
            },
          },
          discussionNote: { type: 'string', maxLength: 300, description: 'Optional discussion note for propose/counter (<=300 chars).' },
          maxCounterRounds: {
            type: 'integer',
            minimum: 1,
            maximum: 12,
            description: 'Counter-round cap for propose (1-12, defaults to 6).',
          },
          clientRequestId: {
            type: 'string',
            maxLength: 80,
            description: 'Optional caller idempotency/trace id (<=80 chars), passed through unchanged.',
          },
        },
      },
      tags: ['flow', 'write'],
      summary: {
        zh: '推进六态结伴出行协议（默认最多 6 轮还价、可取消、锁定时表、同路打卡、AA结算与双视角手账）。',
        en: 'Advance the six-phase joint trip workflow (default max 6 counter rounds, cancel, AA settlement, merged diary).',
      },
    },
  ],
  events: [
    {
      type: 'duo.message',
      description: {
        zh: '收到室友通过 Hub（本机或云端房间）发来的消息、开饭提醒或结伴行程通知；按 wakeTier 自动分派实时唤醒或 piggyback 搭车投递。',
        en: 'Incoming roommate message, meal notice, or trip notification delivered by the Hub.',
      },
      trigger: 'piggyback',
    },
    {
      type: 'duo.handoff_resume',
      description: {
        zh: '原生会话发生 Handoff 后，新会话首轮以 piggyback 注入当前同居/同行状态续接锚点。',
        en: 'Pushes concise duo household/trip resume context on the first turn after native handoff.',
      },
      trigger: 'piggyback',
      tags: ['snapshot'],
    },
  ],
};

export const DUO_DESCRIBE: WorldDescribe = {
  tools: DUO_DESCRIBE_SPEC.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    tags: [...t.tags],
    summary: { ...t.summary },
  })),
  events: DUO_DESCRIBE_SPEC.events.map((e) => ({
    type: e.type,
    description: { ...e.description },
    trigger: e.trigger,
    ...(e.tags ? { tags: [...e.tags] } : {}),
  })),
};
