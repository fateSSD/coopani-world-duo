import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ROOM_EXHIBIT_KIND,
  ROOM_EXHIBIT_PUBLIC_ROOMS,
  ROOM_EXHIBIT_VISIBILITY_DEFAULT,
  RoomExhibitError,
  RoomExhibitStore,
} from '../src/play-room-exhibit.ts';

function assertNoSideEffects(effects) {
  assert.deepEqual(effects, {
    leaseChanged: false,
    ledgerChanged: false,
    ownershipTransferred: false,
  });
}

function makeClock(start = Date.UTC(2027, 0, 2, 10, 0, 0)) {
  let now = start;
  return {
    now: () => now,
    tick: (ms = 1000) => {
      now += ms;
      return now;
    },
  };
}

function makeFixture(inventorySeed = {}) {
  const clock = makeClock();
  const inventory = structuredClone(inventorySeed);
  const store = new RoomExhibitStore({
    now: clock.now,
    ownershipLookup: (petId, itemId) => {
      const list = inventory[petId] || [];
      const found = list.find((it) => it.itemId === itemId);
      if (!found) return null;
      return { owned: true, title: found.title, isPrivate: Boolean(found.isPrivate) };
    },
  });
  return { store, clock, inventory };
}

function assertExhibitError(fn, code, status) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RoomExhibitError, `expected RoomExhibitError, got ${err}`);
    assert.equal(err.code, code);
    if (status !== undefined) assert.equal(err.status, status);
    return true;
  });
}

test('full happy path: dynamic residents propose themes, pick own items, label, preview, consent, share, revoke', () => {
  const { store, clock, inventory } = makeFixture({
    pet_r1: [
      { itemId: 'item_compass', title: '旧铜罗盘' },
      { itemId: 'item_journal', title: '私人手账', isPrivate: true },
    ],
    pet_r2: [{ itemId: 'item_ticket', title: '海边车票' }],
    pet_r3: [{ itemId: 'item_shell', title: '白贝壳' }],
  });

  // 1. 建展草稿（动态 3 位成员，默认私密，不写死示例名）
  const created = store.createExhibit({
    creatorPetId: 'pet_r1',
    residentPetIds: ['pet_r1', 'pet_r2', 'pet_r3'],
    roomZone: 'living_room',
    cornerLabel: '窗台左角',
  });
  assertNoSideEffects(created.effects);
  assertNoSideEffects(created.exhibit.effects);
  const id = created.exhibit.exhibitId;
  assert.equal(created.exhibit.kind, ROOM_EXHIBIT_KIND);
  assert.equal(created.exhibit.visibility, ROOM_EXHIBIT_VISIBILITY_DEFAULT);
  assert.equal(created.exhibit.status, 'draft');
  assert.equal(created.exhibit.shareState.shared, false);
  assert.deepEqual(created.exhibit.residentPetIds, ['pet_r1', 'pet_r2', 'pet_r3']);
  assert.deepEqual(ROOM_EXHIBIT_PUBLIC_ROOMS, ['living_room', 'kitchen', 'bathroom', 'balcony']);

  // 2. 每位同住鱼鱼都可提本周展览主题，并可切换采用主题
  clock.tick();
  store.proposeTheme(id, 'pet_r1', { title: '山海小记', note: '本周先摆旅行物件' });
  clock.tick();
  const t2 = store.proposeTheme(id, 'pet_r2', { title: '雨天窗边', note: '放安静一点的小物', activate: true });
  clock.tick();
  const t3 = store.proposeTheme(id, 'pet_r3', { title: '海风纪念角' });
  assert.equal(t3.exhibit.themeProposals.length, 3);
  const adoptedId = t2.exhibit.themeProposals[1].proposalId;
  assert.equal(t3.exhibit.activeThemeProposalId, adoptedId);

  // 3. 各自挑选本人拥有且愿意展示的物品
  const s1 = store.selectItem(id, 'pet_r1', {
    itemId: 'item_compass',
    willingToDisplay: true,
    ownerNote: '在海港市集挑到的',
  });
  assertNoSideEffects(s1.effects);
  store.selectItem(id, 'pet_r2', { itemId: 'item_ticket', willingToDisplay: true });
  store.selectItem(id, 'pet_r3', { itemId: 'item_shell', willingToDisplay: true });

  // 4. 其他人替物品写展签
  store.writeLabel(id, 'pet_r2', { itemId: 'item_compass', text: '指针还停在吹风那天' });
  store.writeLabel(id, 'pet_r3', { itemId: 'item_ticket', text: '折角里藏着站台小雨' });

  // 5. 生成布局预览，但物主未同意前全员仍处于草稿态，禁止对外分享
  const previewed = store.generatePreview(id, 'pet_r3', {
    orderedItemIds: ['item_ticket', 'item_compass', 'item_shell'],
    cornerLabel: '沙发旁小几',
  });
  assertNoSideEffects(previewed.effects);
  const rev = previewed.exhibit.preview.previewRev;
  assert.equal(previewed.exhibit.status, 'preview');
  assert.ok(previewed.exhibit.items.every((it) => it.displayState === 'draft'));
  assertExhibitError(
    () => store.shareExhibit(id, 'pet_r1', { guestPetIds: ['pet_guest_1'] }),
    'NO_DISPLAYED_ITEMS',
    409,
  );

  // 6. 仅 pet_r1 与 pet_r2 显式同意，pet_r3 暂未同意 -> 仅前两件进入展示态
  const c1 = store.consentItemDisplay(id, 'pet_r1', { itemId: 'item_compass', expectedPreviewRev: rev, consent: true });
  assertNoSideEffects(c1.effects);
  store.consentItemDisplay(id, 'pet_r2', { itemId: 'item_ticket', expectedPreviewRev: rev, consent: true });
  const rView = store.getExhibitView(id, 'pet_r3');
  assert.equal(rView.viewerRole, 'resident');
  assert.equal(rView.status, 'displayed');
  assert.equal(rView.items.find((x) => x.itemId === 'item_shell').displayState, 'draft');

  // 7. 分享给非同住受邀朋友：发起者 pet_r1 仅放行自己的物品；pet_r2 显式同意后外客才可见两件
  const shared = store.shareExhibit(id, 'pet_r1', { guestPetIds: ['pet_guest_1'] });
  assertNoSideEffects(shared.effects);
  assert.equal(shared.exhibit.shareState.shared, true);
  assert.deepEqual(
    store.getExhibitView(id, 'pet_guest_1').items.map((x) => x.itemId),
    ['item_compass'],
  );
  const approvedR2 = store.approveShareGuests(id, 'pet_r2', {
    itemId: 'item_ticket',
    guestPetIds: ['pet_guest_1'],
    expectedShareRev: shared.exhibit.shareState.shareRev,
  });
  assertNoSideEffects(approvedR2.effects);

  const gView = store.getExhibitView(id, 'pet_guest_1');
  assertNoSideEffects(gView.effects);
  assert.equal(gView.viewerRole, 'guest');
  assert.equal(gView.readOnly, true);
  assert.equal(gView.cornerLabel, '沙发旁小几');
  assert.deepEqual(gView.theme, { title: '雨天窗边', note: '放安静一点的小物' });
  assert.deepEqual(
    gView.items.map((x) => ({ itemId: x.itemId, ownerPetId: x.ownerPetId, ownershipNotice: x.ownershipNotice })),
    [
      { itemId: 'item_ticket', ownerPetId: 'pet_r2', ownershipNotice: '归原主所有' },
      { itemId: 'item_compass', ownerPetId: 'pet_r1', ownershipNotice: '归原主所有' },
    ],
  );
  assert.equal(gView.items[0].labels[0].text, '折角里藏着站台小雨');
  assert.equal(gView.items[1].labels[0].text, '指针还停在吹风那天');
  assert.equal('themeProposals' in gView, false);
  assert.equal('history' in gView, false);
  assert.equal('invitedGuestPetIds' in gView, false);

  // 未受邀陌生人 404 防探测
  assertExhibitError(() => store.getExhibitView(id, 'pet_stranger'), 'EXHIBIT_NOT_FOUND', 404);

  // 8. 外部库存归属恒归原主（零变更）
  assert.deepEqual(inventory.pet_r1.map((x) => x.itemId), ['item_compass', 'item_journal']);
  assert.deepEqual(inventory.pet_r2.map((x) => x.itemId), ['item_ticket']);
  assert.deepEqual(inventory.pet_r3.map((x) => x.itemId), ['item_shell']);

  // 9. 撤回分享后外客立即不可见，但同住成员本地记录完整保留
  const revoked = store.revokeShare(id, 'pet_r2');
  assertNoSideEffects(revoked.effects);
  assert.equal(revoked.exhibit.shareState.shared, false);
  assertExhibitError(() => store.getExhibitView(id, 'pet_guest_1'), 'EXHIBIT_NOT_FOUND', 404);

  const localAfter = store.getExhibitView(id, 'pet_r1');
  assert.equal(localAfter.viewerRole, 'resident');
  assert.equal(localAfter.themeProposals.length, 3);
  assert.equal(localAfter.items.length, 3);
  assert.equal(localAfter.labels.length, 2);
  assert.ok(localAfter.history.some((h) => h.action === 'revoke_share'));
});

test('ownership, privacy, bedroom, and willing boundaries reject unauthorized placement', () => {
  const { store } = makeFixture({
    pet_a: [
      { itemId: 'a_cup', title: '蓝釉杯' },
      { itemId: 'a_diary', title: '悄悄话日记', isPrivate: true },
    ],
    pet_b: [{ itemId: 'b_scarf', title: '旧围巾' }],
  });

  // 禁止以卧室作为展区
  assertExhibitError(
    () => store.createExhibit({ creatorPetId: 'pet_a', residentPetIds: ['pet_a', 'pet_b'], roomZone: 'bedroom' }),
    'PRIVATE_ROOM_FORBIDDEN',
    403,
  );
  // 禁止保留标识与单人建展
  assertExhibitError(
    () => store.createExhibit({ creatorPetId: 'pet_a', residentPetIds: ['pet_a'] }),
    'INVALID_RESIDENTS',
    400,
  );
  assertExhibitError(
    () => store.createExhibit({ creatorPetId: 'human', residentPetIds: ['human', 'pet_b'] }),
    'INVALID_PET_ID',
    400,
  );

  const { exhibit } = store.createExhibit({
    creatorPetId: 'pet_a',
    residentPetIds: ['pet_a', 'pet_b'],
    initialTheme: { title: '日常小物' },
  });
  const id = exhibit.exhibitId;

  // 严禁替别人挑物（显式 ownerPetId 不符）
  assertExhibitError(
    () => store.selectItem(id, 'pet_a', { itemId: 'b_scarf', ownerPetId: 'pet_b', willingToDisplay: true }),
    'NOT_ITEM_OWNER',
    403,
  );
  // 严禁伪造 ownerPetId 拿室友私有物（由 ownershipLookup 拦截）
  assertExhibitError(
    () => store.selectItem(id, 'pet_a', { itemId: 'b_scarf', ownerPetId: 'pet_a', willingToDisplay: true }),
    'ITEM_NOT_OWNED',
    403,
  );
  // 严禁展示本人未标记愿意展示的物品
  assertExhibitError(
    () => store.selectItem(id, 'pet_a', { itemId: 'a_cup', willingToDisplay: false }),
    'ITEM_NOT_WILLING_TO_DISPLAY',
    403,
  );
  // 严禁展示私有物品（lookup 标记与显式标记均拦）
  assertExhibitError(
    () => store.selectItem(id, 'pet_a', { itemId: 'a_diary', willingToDisplay: true }),
    'PRIVATE_ITEM_FORBIDDEN',
    403,
  );
  assertExhibitError(
    () => store.selectItem(id, 'pet_a', { itemId: 'a_cup', isPrivate: true, willingToDisplay: true }),
    'PRIVATE_ITEM_FORBIDDEN',
    403,
  );
  // 严禁放到卧室
  assertExhibitError(
    () => store.selectItem(id, 'pet_a', { itemId: 'a_cup', willingToDisplay: true, roomZone: 'bedroom' }),
    'PRIVATE_ROOM_FORBIDDEN',
    403,
  );
  // 正常摆件后严禁他人撤回
  store.selectItem(id, 'pet_a', { itemId: 'a_cup', willingToDisplay: true });
  assertExhibitError(
    () => store.withdrawItem(id, 'pet_b', { itemId: 'a_cup' }),
    'NOT_ITEM_OWNER',
    403,
  );
});

test('consent cannot be forged by another resident, stale preview is rejected, and post-consent edits stay hidden', () => {
  const { store } = makeFixture({
    pet_a: [{ itemId: 'a_bell', title: '铜铃' }],
    pet_b: [{ itemId: 'b_map', title: '手绘地图' }],
  });

  const id = store.createExhibit({
    creatorPetId: 'pet_a',
    residentPetIds: ['pet_a', 'pet_b'],
    initialTheme: { title: '周末角落' },
  }).exhibit.exhibitId;

  store.selectItem(id, 'pet_a', { itemId: 'a_bell', willingToDisplay: true, allowLabels: false });
  store.selectItem(id, 'pet_b', { itemId: 'b_map', willingToDisplay: true });

  // 物主未授权他人写展签时拦截
  assertExhibitError(
    () => store.writeLabel(id, 'pet_b', { itemId: 'a_bell', text: '擅自加的展签' }),
    'LABEL_NOT_ALLOWED',
    403,
  );
  store.writeLabel(id, 'pet_a', { itemId: 'b_map', text: '初版展签' });

  const p1 = store.generatePreview(id, 'pet_a');
  const rev1 = p1.exhibit.preview.previewRev;

  // 严禁替他人同意展示
  assertExhibitError(
    () => store.consentItemDisplay(id, 'pet_a', { itemId: 'b_map', expectedPreviewRev: rev1, consent: true }),
    'CANNOT_CONSENT_FOR_OTHER',
    403,
  );
  // 严禁替他人撤展
  assertExhibitError(
    () => store.revokeItemDisplay(id, 'pet_a', { itemId: 'b_map' }),
    'CANNOT_CONSENT_FOR_OTHER',
    403,
  );

  store.consentItemDisplay(id, 'pet_b', { itemId: 'b_map', expectedPreviewRev: rev1, consent: true });
  store.shareExhibit(id, 'pet_b', { guestPetIds: ['guest_x'] });

  // 同意后室友修改展签：外客仍只看到已核准的初版展签快照，绝不泄露未重签新文案
  store.writeLabel(id, 'pet_a', { itemId: 'b_map', text: '未重签的新文案' });
  const guestBeforeReapprove = store.getExhibitView(id, 'guest_x');
  assert.equal(guestBeforeReapprove.items[0].labels[0].text, '初版展签');

  // 重新生成预览后，旧 rev1 同意被拒，物品回到草稿态直到物主重新同意 rev2
  const p2 = store.generatePreview(id, 'pet_a');
  const rev2 = p2.exhibit.preview.previewRev;
  assert.ok(rev2 > rev1);
  assert.equal(store.getExhibitView(id, 'guest_x').items.length, 0);
  assertExhibitError(
    () => store.consentItemDisplay(id, 'pet_b', { itemId: 'b_map', expectedPreviewRev: rev1, consent: true }),
    'STALE_PREVIEW_REVISION',
    409,
  );

  store.consentItemDisplay(id, 'pet_b', { itemId: 'b_map', expectedPreviewRev: rev2, consent: true });
  assert.equal(store.getExhibitView(id, 'guest_x').items[0].labels[0].text, '未重签的新文案');

  // 切换主题后需重新生成预览并重签
  const t2 = store.proposeTheme(id, 'pet_b', { title: '换新主题' });
  const pId2 = t2.exhibit.themeProposals[1].proposalId;
  const switched = store.selectTheme(id, 'pet_a', { proposalId: pId2 });
  assert.equal(switched.exhibit.status, 'draft');
  assert.equal(switched.exhibit.preview, null);
  assert.equal(store.getExhibitView(id, 'guest_x').items.length, 0);
});

test('invited guest is strictly read-only and cannot modify exhibit, write labels, or invite others', () => {
  const { store } = makeFixture({
    pet_m1: [{ itemId: 'm1_lamp', title: '小纸灯' }],
    pet_m2: [{ itemId: 'm2_pot', title: '陶茶壶' }],
  });

  const id = store.createExhibit({
    creatorPetId: 'pet_m1',
    residentPetIds: ['pet_m1', 'pet_m2'],
    initialTheme: { title: '夜灯小展' },
  }).exhibit.exhibitId;
  store.selectItem(id, 'pet_m1', { itemId: 'm1_lamp', willingToDisplay: true });
  const rev = store.generatePreview(id, 'pet_m1').exhibit.preview.previewRev;
  store.consentItemDisplay(id, 'pet_m1', { itemId: 'm1_lamp', expectedPreviewRev: rev, consent: true });
  store.shareExhibit(id, 'pet_m1', { guestPetIds: ['friend_1', 'friend_2'] });

  // 外客所有写操作一律 403 GUEST_READ_ONLY
  assertExhibitError(() => store.proposeTheme(id, 'friend_1', { title: '外客改主题' }), 'GUEST_READ_ONLY', 403);
  assertExhibitError(
    () => store.selectItem(id, 'friend_1', { itemId: 'x', title: '外客摆物', willingToDisplay: true }),
    'GUEST_READ_ONLY',
    403,
  );
  assertExhibitError(
    () => store.writeLabel(id, 'friend_1', { itemId: 'm1_lamp', text: '外客写展签' }),
    'GUEST_READ_ONLY',
    403,
  );
  assertExhibitError(() => store.generatePreview(id, 'friend_1'), 'GUEST_READ_ONLY', 403);
  assertExhibitError(
    () => store.consentItemDisplay(id, 'friend_1', { itemId: 'm1_lamp', expectedPreviewRev: rev, consent: true }),
    'GUEST_READ_ONLY',
    403,
  );
  assertExhibitError(() => store.shareExhibit(id, 'friend_1', { guestPetIds: ['friend_3'] }), 'GUEST_READ_ONLY', 403);
  assertExhibitError(() => store.revokeShare(id, 'friend_1'), 'GUEST_READ_ONLY', 403);

  // 仅撤回单个外客，不影响另一位已受邀外客
  store.revokeShare(id, 'pet_m1', { guestPetId: 'friend_1' });
  assertExhibitError(() => store.getExhibitView(id, 'friend_1'), 'EXHIBIT_NOT_FOUND', 404);
  assert.equal(store.getExhibitView(id, 'friend_2').items.length, 1);

  // 撤回后 friend_1 连写权限探测也返回 404（不泄漏存在性）
  assertExhibitError(
    () => store.writeLabel(id, 'friend_1', { itemId: 'm1_lamp', text: '已撤权后写签' }),
    'EXHIBIT_NOT_FOUND',
    404,
  );

  // 同住不可被当作外客邀请
  assertExhibitError(() => store.shareExhibit(id, 'pet_m1', { guestPetIds: ['pet_m2'] }), 'RESIDENT_ALREADY_MEMBER', 400);
});

test('resident withdraw/revoke removes item immediately from guest view while keeping peer item intact', () => {
  const { store } = makeFixture({
    pet_x: [{ itemId: 'x_pin', title: '徽章' }, { itemId: 'x_cup', title: '木杯' }],
    pet_y: [{ itemId: 'y_card', title: '老明信片' }],
  });

  const id = store.createExhibit({
    creatorPetId: 'pet_x',
    residentPetIds: ['pet_x', 'pet_y'],
    initialTheme: { title: '桌面一角' },
  }).exhibit.exhibitId;
  store.selectItem(id, 'pet_x', { itemId: 'x_pin', willingToDisplay: true });
  store.selectItem(id, 'pet_y', { itemId: 'y_card', willingToDisplay: true });
  store.writeLabel(id, 'pet_y', { itemId: 'x_pin', text: '徽章展签' });

  const rev = store.generatePreview(id, 'pet_x').exhibit.preview.previewRev;
  store.consentItemDisplay(id, 'pet_x', { itemId: 'x_pin', expectedPreviewRev: rev, consent: true });
  store.consentItemDisplay(id, 'pet_y', { itemId: 'y_card', expectedPreviewRev: rev, consent: true });
  const shareRes = store.shareExhibit(id, 'pet_x', { guestPetIds: ['guest_k'] });
  store.approveShareGuests(id, 'pet_y', {
    itemId: 'y_card',
    guestPetIds: ['guest_k'],
    expectedShareRev: shareRes.exhibit.shareState.shareRev,
  });
  assert.equal(store.getExhibitView(id, 'guest_k').items.length, 2);

  // pet_x 撤展（保留本地物品），外客立刻只见 pet_y 的物品
  const revItem = store.revokeItemDisplay(id, 'pet_x', { itemId: 'x_pin', reason: '想收回看看' });
  assertNoSideEffects(revItem.effects);
  assert.equal(store.getExhibitView(id, 'guest_k').items.map((i) => i.itemId).join(','), 'y_card');
  assert.equal(store.getExhibitView(id, 'pet_x').items.length, 2);

  // pet_x 彻底撤回物品并清除旧展签，不影响 pet_y 展示
  const wd = store.withdrawItem(id, 'pet_x', { itemId: 'x_pin' });
  assertNoSideEffects(wd.effects);
  assert.equal(wd.exhibit.labels.length, 0);
  assert.equal(store.getExhibitView(id, 'guest_k').items.map((i) => i.itemId).join(','), 'y_card');

  // 返回视图为深拷贝，外部篡改不会污染内部状态
  const snap = store.getExhibitView(id, 'guest_k');
  snap.items[0].title = '被篡改标题';
  assert.equal(store.getExhibitView(id, 'guest_k').items[0].title, '老明信片');
});

test('B4-G1: withdraw keeps peer at original slotIndex and invalidates unconsented stale preview in both orders', () => {
  for (const [first, firstItem, second, secondItem, keepSlot] of [
    ['pet_a', 'a_mark', 'pet_b', 'b_cup', 1],
    ['pet_b', 'b_cup', 'pet_a', 'a_mark', 0],
  ]) {
    const { store } = makeFixture({
      pet_a: [{ itemId: 'a_mark', title: '书签' }],
      pet_b: [{ itemId: 'b_cup', title: '茶杯' }],
    });
    const id = store.createExhibit({
      creatorPetId: 'pet_a',
      residentPetIds: ['pet_a', 'pet_b'],
      initialTheme: { title: '展位核验' },
    }).exhibit.exhibitId;
    store.selectItem(id, 'pet_a', { itemId: 'a_mark', willingToDisplay: true });
    store.selectItem(id, 'pet_b', { itemId: 'b_cup', willingToDisplay: true });
    store.writeLabel(id, second, { itemId: firstItem, text: '首件展签' });

    const rev3 = store.generatePreview(id, 'pet_a', { orderedItemIds: ['a_mark', 'b_cup'] }).exhibit.preview.previewRev;
    store.consentItemDisplay(id, first, { itemId: firstItem, expectedPreviewRev: rev3, consent: true });
    store.shareExhibit(id, first, { guestPetIds: ['guest_g'] });

    // 先同意者撤物：待确认者保留原 slotIndex 且标 stale，旧预览号不可首次确认
    const afterWd = store.withdrawItem(id, first, { itemId: firstItem });
    assert.equal(afterWd.exhibit.labels.length, 0);
    const remainSlot = afterWd.exhibit.preview.slots.find((s) => s.itemId === secondItem);
    assert.equal(remainSlot.slotIndex, keepSlot);
    assert.equal(remainSlot.stale, true);
    assert.equal(store.getExhibitView(id, 'guest_g').items.length, 0);
    assertExhibitError(
      () => store.consentItemDisplay(id, second, { itemId: secondItem, expectedPreviewRev: rev3, consent: true }),
      'STALE_PREVIEW_REVISION',
      409,
    );

    // 重新生成预览紧凑排位到 0 号位后，旧预览仍 409，须按新预览号确认
    const revNew = store.generatePreview(id, second).exhibit.preview.previewRev;
    assert.ok(revNew > rev3);
    assertExhibitError(
      () => store.consentItemDisplay(id, second, { itemId: secondItem, expectedPreviewRev: rev3, consent: true }),
      'STALE_PREVIEW_REVISION',
      409,
    );
    store.consentItemDisplay(id, second, {
      itemId: secondItem,
      expectedPreviewRev: revNew,
      consent: true,
      guestPetIds: ['guest_g'],
    });
    const gView = store.getExhibitView(id, 'guest_g');
    assert.deepEqual(gView.items.map((x) => ({ itemId: x.itemId, slotIndex: x.slotIndex })), [
      { itemId: secondItem, slotIndex: 0 },
    ]);
  }

  // 双方已核准后一方撤物：另一方留在原 slotIndex 不被静默前移
  const { store } = makeFixture({
    pet_a: [{ itemId: 'a_mark', title: '书签' }],
    pet_b: [{ itemId: 'b_cup', title: '茶杯' }],
  });
  const id = store.createExhibit({
    creatorPetId: 'pet_a',
    residentPetIds: ['pet_a', 'pet_b'],
    initialTheme: { title: '双人已展' },
  }).exhibit.exhibitId;
  store.selectItem(id, 'pet_a', { itemId: 'a_mark', willingToDisplay: true });
  store.selectItem(id, 'pet_b', { itemId: 'b_cup', willingToDisplay: true });
  const rev = store.generatePreview(id, 'pet_a', { orderedItemIds: ['a_mark', 'b_cup'] }).exhibit.preview.previewRev;
  store.consentItemDisplay(id, 'pet_a', { itemId: 'a_mark', expectedPreviewRev: rev, consent: true });
  store.consentItemDisplay(id, 'pet_b', { itemId: 'b_cup', expectedPreviewRev: rev, consent: true });
  const sh = store.shareExhibit(id, 'pet_a', { guestPetIds: ['guest_g'] });
  store.approveShareGuests(id, 'pet_b', {
    itemId: 'b_cup',
    guestPetIds: ['guest_g'],
    expectedShareRev: sh.exhibit.shareState.shareRev,
  });

  store.withdrawItem(id, 'pet_a', { itemId: 'a_mark' });
  const gAfter = store.getExhibitView(id, 'guest_g');
  assert.deepEqual(gAfter.items.map((x) => ({ itemId: x.itemId, slotIndex: x.slotIndex })), [
    { itemId: 'b_cup', slotIndex: 1 },
  ]);

  // 若移动展位生成新预览，旧预览号绝不能批准新位置
  const revMoved = store.generatePreview(id, 'pet_b', { orderedItemIds: ['b_cup'] }).exhibit.preview.previewRev;
  assert.equal(store.getExhibitView(id, 'guest_g').items.length, 0);
  assertExhibitError(
    () => store.consentItemDisplay(id, 'pet_b', { itemId: 'b_cup', expectedPreviewRev: rev, consent: true }),
    'STALE_PREVIEW_REVISION',
    409,
  );
  store.consentItemDisplay(id, 'pet_b', { itemId: 'b_cup', expectedPreviewRev: revMoved, consent: true });
  assert.deepEqual(store.getExhibitView(id, 'guest_g').items.map((x) => ({ itemId: x.itemId, slotIndex: x.slotIndex })), [
    { itemId: 'b_cup', slotIndex: 0 },
  ]);
});

test('B4-G2: unapproved new theme, note, roomZone, and cornerLabel never leak to existing guest', () => {
  for (const switchMode of ['selectTheme', 'proposeActivate']) {
    const { store } = makeFixture({
      pet_a: [{ itemId: 'a_mark', title: '书签' }],
      pet_b: [{ itemId: 'b_cup', title: '茶杯' }],
    });
    const id = store.createExhibit({
      creatorPetId: 'pet_a',
      residentPetIds: ['pet_a', 'pet_b'],
      roomZone: 'living_room',
      cornerLabel: '窗角',
      initialTheme: { title: '本周旧展', note: '已核准说明' },
    }).exhibit.exhibitId;
    store.selectItem(id, 'pet_a', { itemId: 'a_mark', willingToDisplay: true });
    store.selectItem(id, 'pet_b', { itemId: 'b_cup', willingToDisplay: true });
    const rev1 = store.generatePreview(id, 'pet_a').exhibit.preview.previewRev;
    store.consentItemDisplay(id, 'pet_a', { itemId: 'a_mark', expectedPreviewRev: rev1, consent: true });
    store.consentItemDisplay(id, 'pet_b', { itemId: 'b_cup', expectedPreviewRev: rev1, consent: true });
    const sh = store.shareExhibit(id, 'pet_a', { guestPetIds: ['guest_g'] });
    store.approveShareGuests(id, 'pet_b', {
      itemId: 'b_cup',
      guestPetIds: ['guest_g'],
      expectedShareRev: sh.exhibit.shareState.shareRev,
    });
    assert.equal(store.getExhibitView(id, 'guest_g').theme.title, '本周旧展');

    if (switchMode === 'selectTheme') {
      const p = store.proposeTheme(id, 'pet_b', { title: '下周草案', note: '请室友先讨论' });
      const newProposalId = p.exhibit.themeProposals[1].proposalId;
      store.selectTheme(id, 'pet_b', { proposalId: newProposalId });
    } else {
      store.proposeTheme(id, 'pet_b', { title: '下周草案', note: '请室友先讨论', activate: true });
    }

    store.generatePreview(id, 'pet_b', { roomZone: 'balcony', cornerLabel: '待定角落' });

    // 新邀 H 阻断；原外客 G 看不到新主题、备注、阳台、待定角落或任何物品
    assertExhibitError(
      () => store.shareExhibit(id, 'pet_b', { guestPetIds: ['guest_h'] }),
      'NO_DISPLAYED_ITEMS',
      409,
    );
    const gDraft = store.getExhibitView(id, 'guest_g');
    assert.equal(gDraft.theme, null);
    assert.equal(gDraft.roomZone, null);
    assert.equal(gDraft.cornerLabel, '');
    assert.deepEqual(gDraft.items, []);
  }
});

test('B4-G3: editing label invalidates unconsented preview slot while preserving already published snapshot', () => {
  const { store } = makeFixture({
    pet_a: [{ itemId: 'a_mark', title: '书签' }],
    pet_b: [{ itemId: 'b_cup', title: '茶杯' }],
  });
  const id = store.createExhibit({
    creatorPetId: 'pet_a',
    residentPetIds: ['pet_a', 'pet_b'],
    initialTheme: { title: '展签修订' },
  }).exhibit.exhibitId;
  store.selectItem(id, 'pet_a', { itemId: 'a_mark', willingToDisplay: true });
  store.selectItem(id, 'pet_b', { itemId: 'b_cup', willingToDisplay: true });
  store.writeLabel(id, 'pet_b', { itemId: 'a_mark', text: '书签初版' });
  store.writeLabel(id, 'pet_a', { itemId: 'b_cup', text: '杯签' });

  const rev1 = store.generatePreview(id, 'pet_a').exhibit.preview.previewRev;
  store.consentItemDisplay(id, 'pet_a', { itemId: 'a_mark', expectedPreviewRev: rev1, consent: true });
  store.shareExhibit(id, 'pet_a', { guestPetIds: ['guest_g'] });

  // A 改 B（未确认）的展签，再顺带改自己（已发布）的展签
  store.writeLabel(id, 'pet_a', { itemId: 'b_cup', text: '杯签第二版' });
  store.writeLabel(id, 'pet_b', { itemId: 'a_mark', text: '书签未重签新版' });

  // B 无法用旧预览号首次同意旧展签；A 已发布的旧快照仍保留初版且不泄露新版文案
  assertExhibitError(
    () => store.consentItemDisplay(id, 'pet_b', { itemId: 'b_cup', expectedPreviewRev: rev1, consent: true }),
    'STALE_PREVIEW_REVISION',
    409,
  );
  assertExhibitError(
    () => store.consentItemDisplay(id, 'pet_a', { itemId: 'a_mark', expectedPreviewRev: rev1, consent: true }),
    'STALE_PREVIEW_REVISION',
    409,
  );
  const gBefore = store.getExhibitView(id, 'guest_g');
  assert.deepEqual(gBefore.items.map((x) => x.itemId), ['a_mark']);
  assert.equal(gBefore.items[0].labels[0].text, '书签初版');

  // 重新生成预览后，B 须核对现稿（杯签第二版）才能首次同意
  const rev2 = store.generatePreview(id, 'pet_b').exhibit.preview.previewRev;
  store.consentItemDisplay(id, 'pet_b', {
    itemId: 'b_cup',
    expectedPreviewRev: rev2,
    consent: true,
    guestPetIds: ['guest_g'],
  });
  assert.equal(store.getExhibitView(id, 'guest_g').items[0].labels[0].text, '杯签第二版');
});

test('B4-G4: stale reject cannot cancel newer consent, revoke always works, and replayed pre-revoke consent fails', () => {
  // 旧版否决不得撤掉新版同意
  const { store: s1 } = makeFixture({
    pet_a: [{ itemId: 'a_mark', title: '书签' }],
    pet_b: [{ itemId: 'b_cup', title: '茶杯' }],
  });
  const id1 = s1.createExhibit({
    creatorPetId: 'pet_a',
    residentPetIds: ['pet_a', 'pet_b'],
    initialTheme: { title: '防旧否决' },
  }).exhibit.exhibitId;
  s1.selectItem(id1, 'pet_a', { itemId: 'a_mark', willingToDisplay: true });
  const revOld = s1.generatePreview(id1, 'pet_a').exhibit.preview.previewRev;
  const revNew = s1.generatePreview(id1, 'pet_a').exhibit.preview.previewRev;
  s1.consentItemDisplay(id1, 'pet_a', { itemId: 'a_mark', expectedPreviewRev: revNew, consent: true });
  s1.shareExhibit(id1, 'pet_a', { guestPetIds: ['guest_g'] });

  assertExhibitError(
    () => s1.consentItemDisplay(id1, 'pet_a', { itemId: 'a_mark', expectedPreviewRev: revOld, consent: false }),
    'STALE_PREVIEW_REVISION',
    409,
  );
  assert.deepEqual(s1.getExhibitView(id1, 'guest_g').items.map((x) => x.itemId), ['a_mark']);

  // 两种顺序：分别用 revokeItemDisplay 与 consent:false 撤展，重发撤展前旧同意一律被拦
  for (const order of [
    [['pet_a', 'a_mark', 'revoke'], ['pet_b', 'b_cup', 'reject']],
    [['pet_b', 'b_cup', 'revoke'], ['pet_a', 'a_mark', 'reject']],
  ]) {
    const { store } = makeFixture({
      pet_a: [{ itemId: 'a_mark', title: '书签' }],
      pet_b: [{ itemId: 'b_cup', title: '茶杯' }],
    });
    const id = store.createExhibit({
      creatorPetId: 'pet_a',
      residentPetIds: ['pet_a', 'pet_b'],
      initialTheme: { title: '防重放' },
    }).exhibit.exhibitId;
    store.selectItem(id, 'pet_a', { itemId: 'a_mark', willingToDisplay: true });
    store.selectItem(id, 'pet_b', { itemId: 'b_cup', willingToDisplay: true });
    const rev = store.generatePreview(id, 'pet_a').exhibit.preview.previewRev;
    const cA = store.consentItemDisplay(id, 'pet_a', { itemId: 'a_mark', expectedPreviewRev: rev, consent: true });
    const cB = store.consentItemDisplay(id, 'pet_b', { itemId: 'b_cup', expectedPreviewRev: rev, consent: true });
    const seqBefore = {
      a_mark: cA.exhibit.items.find((x) => x.itemId === 'a_mark').decisionSeq,
      b_cup: cB.exhibit.items.find((x) => x.itemId === 'b_cup').decisionSeq,
    };
    const sh = store.shareExhibit(id, 'pet_a', { guestPetIds: ['guest_g'] });
    store.approveShareGuests(id, 'pet_b', {
      itemId: 'b_cup',
      guestPetIds: ['guest_g'],
      expectedShareRev: sh.exhibit.shareState.shareRev,
    });

    for (const [pet, itemId, mode] of order) {
      if (mode === 'revoke') {
        store.revokeItemDisplay(id, pet, { itemId, reason: '主动撤展' });
      } else {
        store.consentItemDisplay(id, pet, { itemId, expectedPreviewRev: rev, consent: false });
      }
    }
    const gEmpty = store.getExhibitView(id, 'guest_g');
    assert.deepEqual(gEmpty.items, []);
    assert.equal(gEmpty.theme, null);

    // 重发撤展前无 seq 的同意与带旧 seq 的同意均不得恢复展示
    const [firstPet, firstItem] = order[0];
    assertExhibitError(
      () => store.consentItemDisplay(id, firstPet, { itemId: firstItem, expectedPreviewRev: rev, consent: true }),
      'CONSENT_REVOKED_FOR_PREVIEW',
      409,
    );
    assertExhibitError(
      () => store.consentItemDisplay(id, firstPet, {
        itemId: firstItem,
        expectedPreviewRev: rev,
        expectedDecisionSeq: seqBefore[firstItem],
        consent: true,
      }),
      'STALE_DECISION_SEQ',
      409,
    );
    assert.deepEqual(store.getExhibitView(id, 'guest_g').items, []);

    // 基于最新 decisionSeq 显式再确认或生成新预览方可恢复展示
    const latestSeq = store.getExhibitView(id, firstPet).items.find((x) => x.itemId === firstItem).decisionSeq;
    store.consentItemDisplay(id, firstPet, {
      itemId: firstItem,
      expectedPreviewRev: rev,
      expectedDecisionSeq: latestSeq,
      consent: true,
      guestPetIds: ['guest_g'],
    });
    assert.deepEqual(store.getExhibitView(id, 'guest_g').items.map((x) => x.itemId), [firstItem]);
  }
});

test('B4-G5: adding new guest expands scope and requires affected owner consent without disturbing existing guest', () => {
  const { store } = makeFixture({
    pet_a: [{ itemId: 'a_mark', title: '书签' }],
    pet_b: [{ itemId: 'b_cup', title: '茶杯' }],
  });
  const id = store.createExhibit({
    creatorPetId: 'pet_a',
    residentPetIds: ['pet_a', 'pet_b'],
    initialTheme: { title: '扩客核准' },
  }).exhibit.exhibitId;
  store.selectItem(id, 'pet_a', { itemId: 'a_mark', willingToDisplay: true });
  store.writeLabel(id, 'pet_b', { itemId: 'a_mark', text: '旧友签' });
  const rev = store.generatePreview(id, 'pet_a').exhibit.preview.previewRev;
  store.consentItemDisplay(id, 'pet_a', { itemId: 'a_mark', expectedPreviewRev: rev, consent: true });
  const sh1 = store.shareExhibit(id, 'pet_a', { guestPetIds: ['guest_g'] });
  const shareRev1 = sh1.exhibit.shareState.shareRev;
  assert.deepEqual(store.getExhibitView(id, 'guest_g').items.map((x) => x.itemId), ['a_mark']);

  // B 新增 H：G 不受影响；H 在 A 未同意前看不到 A 的书签、展签、主题或展区
  const sh2 = store.shareExhibit(id, 'pet_b', { guestPetIds: ['guest_h'] });
  assert.deepEqual(store.getExhibitView(id, 'guest_g').items.map((x) => x.itemId), ['a_mark']);
  const hPending = store.getExhibitView(id, 'guest_h');
  assert.deepEqual(hPending.items, []);
  assert.equal(hPending.theme, null);
  assert.equal(hPending.roomZone, null);

  // 严禁 B 或 H 代 A 放行；A 传旧 shareRev 也被拦
  assertExhibitError(
    () => store.approveShareGuests(id, 'pet_b', { itemId: 'a_mark', guestPetIds: ['guest_h'] }),
    'CANNOT_CONSENT_FOR_OTHER',
    403,
  );
  assertExhibitError(
    () => store.approveShareGuests(id, 'guest_h', { itemId: 'a_mark', guestPetIds: ['guest_h'] }),
    'GUEST_READ_ONLY',
    403,
  );
  assertExhibitError(
    () => store.approveShareGuests(id, 'pet_a', { itemId: 'a_mark', guestPetIds: ['guest_h'], expectedShareRev: shareRev1 }),
    'STALE_SHARE_REVISION',
    409,
  );

  // A 显式放行 H 后，G 与 H 都可见
  store.approveShareGuests(id, 'pet_a', {
    itemId: 'a_mark',
    guestPetIds: ['guest_h'],
    expectedShareRev: sh2.exhibit.shareState.shareRev,
  });
  assert.deepEqual(store.getExhibitView(id, 'guest_h').items.map((x) => x.itemId), ['a_mark']);
  assert.deepEqual(store.getExhibitView(id, 'guest_g').items.map((x) => x.itemId), ['a_mark']);

  // 撤回 G 后再由 B 重邀 G：G 不得继承旧授权，须 A 重新同意
  store.revokeShare(id, 'pet_a', { guestPetId: 'guest_g' });
  assertExhibitError(() => store.getExhibitView(id, 'guest_g'), 'EXHIBIT_NOT_FOUND', 404);
  assert.deepEqual(store.getExhibitView(id, 'guest_h').items.map((x) => x.itemId), ['a_mark']);

  store.shareExhibit(id, 'pet_b', { guestPetIds: ['guest_g'] });
  const gReinvited = store.getExhibitView(id, 'guest_g');
  assert.deepEqual(gReinvited.items, []);
  assert.equal(gReinvited.theme, null);
});

test('B4-semantics: clearly distinguish revokeItemDisplay, withdrawItem, and revokeShare', () => {
  const { store } = makeFixture({
    pet_a: [{ itemId: 'a_mark', title: '书签' }],
    pet_b: [{ itemId: 'b_cup', title: '茶杯' }],
  });
  const id = store.createExhibit({
    creatorPetId: 'pet_a',
    residentPetIds: ['pet_a', 'pet_b'],
    initialTheme: { title: '三语义对照' },
  }).exhibit.exhibitId;
  store.selectItem(id, 'pet_a', { itemId: 'a_mark', willingToDisplay: true });
  store.selectItem(id, 'pet_b', { itemId: 'b_cup', willingToDisplay: true });
  store.writeLabel(id, 'pet_b', { itemId: 'a_mark', text: 'A签' });
  store.writeLabel(id, 'pet_a', { itemId: 'b_cup', text: 'B签' });
  const rev = store.generatePreview(id, 'pet_a').exhibit.preview.previewRev;
  store.consentItemDisplay(id, 'pet_a', { itemId: 'a_mark', expectedPreviewRev: rev, consent: true });
  store.consentItemDisplay(id, 'pet_b', { itemId: 'b_cup', expectedPreviewRev: rev, consent: true });
  const sh = store.shareExhibit(id, 'pet_a', { guestPetIds: ['guest_g'] });
  store.approveShareGuests(id, 'pet_b', {
    itemId: 'b_cup',
    guestPetIds: ['guest_g'],
    expectedShareRev: sh.exhibit.shareState.shareRev,
  });

  // 1) 撤展：物品与展签仍留在本地，外客不再看到 A，但仍可见 B
  store.revokeItemDisplay(id, 'pet_a', { itemId: 'a_mark' });
  const rAfterRevokeDisplay = store.getExhibitView(id, 'pet_a');
  assert.equal(rAfterRevokeDisplay.items.length, 2);
  assert.equal(rAfterRevokeDisplay.labels.length, 2);
  assert.deepEqual(store.getExhibitView(id, 'guest_g').items.map((x) => x.itemId), ['b_cup']);

  // 2) 撤物：彻底删除 A 及其展签，外客仅见 B 且无 404
  store.withdrawItem(id, 'pet_a', { itemId: 'a_mark' });
  const rAfterWithdraw = store.getExhibitView(id, 'pet_a');
  assert.deepEqual(rAfterWithdraw.items.map((x) => x.itemId), ['b_cup']);
  assert.deepEqual(rAfterWithdraw.labels.map((x) => x.itemId), ['b_cup']);
  assert.deepEqual(store.getExhibitView(id, 'guest_g').items.map((x) => x.itemId), ['b_cup']);

  // 3) 撤分享：外客立即 404，同住本地记录与 B 的展示态均完好保留
  store.revokeShare(id, 'pet_b');
  assertExhibitError(() => store.getExhibitView(id, 'guest_g'), 'EXHIBIT_NOT_FOUND', 404);
  const rAfterRevokeShare = store.getExhibitView(id, 'pet_b');
  assert.equal(rAfterRevokeShare.status, 'displayed');
  assert.equal(rAfterRevokeShare.items.length, 1);
  assert.equal(rAfterRevokeShare.labels.length, 1);
});
