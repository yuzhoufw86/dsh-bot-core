import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../index.js';
import { GrowthService, isQuietAt, resolveGrowthConfig } from '../src/growth.js';
import { BotCore } from '../src/service.js';
import { MemoryStore } from '../src/store.js';

const logger = { info() {}, warn() {} };
const makeService = async (t, config = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-growth-'));
  let now = Date.parse('2027-01-04T01:30:00.000Z'); // 09:30 in Asia/Shanghai
  const clock = () => new Date(now);
  const clockMs = () => now;
  const store = new MemoryStore({ root, clock });
  const bots = [{ id: 'alice', enabled: true }, { id: 'bob', enabled: true }];
  const growth = new GrowthService({
    store, bots, clock, logger,
    config: { timeZone: 'Asia/Shanghai', quietStart: '22:00', quietEnd: '08:00', minGapHours: 1, maxPerDay: 1, ...config },
  });
  t.after(() => growth.stop());
  return { root, store, growth, setNow: (iso) => { now = Date.parse(iso); }, now: clockMs };
};

test('private profile and grown self evolve from evidence, can be corrected or forgotten, and never cross Bots', async (t) => {
  const { growth, store, setNow } = await makeService(t);
  const first = await growth.observeProfile('alice', {
    category: 'need', basis: 'inferred', confidence: 0.45, text: '正在准备一次重要的转岗面试，需要具体、简短的帮助',
    evidence: '用户连续询问如何把项目经验讲清楚',
  }, { sessionId: 's-alice', channel: 'native' });
  assert.equal(first.basis, 'inferred');
  assert.equal(first.confidence, 0.45);
  const repeated = await growth.observeProfile('alice', {
    category: 'need', basis: 'inferred', confidence: 0.7, text: first.text,
  });
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.seenCount, 2);
  assert.equal(repeated.confidence, 0.45, 'assistant repeats never count as new user evidence');
  setNow('2027-01-04T02:00:00.000Z');
  const stated = await growth.reviseProfile('alice', {
    profileId: first.id, basis: 'stated', confidence: 0.3, reason: '用户明确确认了这一点',
  });
  assert.equal(stated.basis, 'stated');
  assert.equal(stated.confidence, 1);

  const learned = await growth.refineSelf('alice', {
    action: 'add', facet: 'voice', text: '先问清目标，再给对方一个可以马上行动的小步骤',
  }, { sessionId: 's-alice', channel: 'native' });
  assert.equal(learned.facet, 'voice');
  const retired = await growth.refineSelf('alice', { action: 'retire', itemId: learned.id, evidence: '这种语气并不适合所有场景' });
  assert.equal(retired.status, 'retired');

  const bobSameText = await growth.observeProfile('bob', { category: 'need', basis: 'inferred', text: first.text });
  assert.notEqual(bobSameText.id, first.id);
  const alicePrompt = growth.renderPromptSync('alice');
  assert.match(alicePrompt, /Private evolving user understanding/);
  assert.match(alicePrompt, /fallible; never read aloud as a dossier/);
  assert.match(alicePrompt, /当前|正在准备/);
  assert.equal(alicePrompt.includes(bobSameText.id), false);
  assert.match(growth.renderPromptSync('bob'), /fallible; never read aloud/);
  assert.equal(growth.renderPromptSync('bob').includes(first.id), false);

  const afterForget = await growth.forgetProfile('alice', { profileId: first.id, reason: '用户要求不要再保留' });
  assert.equal(afterForget.status, 'forgotten');
  assert.equal(growth.renderPromptSync('alice').includes(first.text), false);
  assert.equal(JSON.stringify((await growth.read('bob')).profile).includes(first.id), false);
  const state = await growth.read('alice');
  assert.deepEqual(state.logs.filter((entry) => entry.kind === 'profile').map((entry) => entry.action), ['add', 'revise', 'forget']);
  assert.equal(state.logs.find((entry) => entry.action === 'revise').reason, '用户明确确认了这一点');
  assert.equal(growth.renderPromptSync('alice').includes('用户明确确认了这一点'), false, 'audit details are not prompt data');
  assert.equal((await store.read('bob')).growth.profile.length, 1);

  const rejected = 'api_key=not-a-real-credential-1234567890';
  assert.throws(() => growth.observeProfile('alice', { category: 'context', basis: 'stated', text: rejected }), /credential material/);
  assert.equal(JSON.stringify(await growth.read('alice')).includes('not-a-real-credential'), false);
});

test('proactive outreach is a grounded per-Bot queue gated by quiet hours, gap, daily cap, pause and expiry', async (t) => {
  const { growth, setNow } = await makeService(t, { minGapHours: 1, maxPerDay: 1 });
  const profile = await growth.observeProfile('alice', { category: 'goal', basis: 'stated', text: '周五前完成作品集初稿' });
  const delivered = [];
  growth.setDeliverer(async ({ bot }, offer) => { delivered.push({ botId: bot.id, offer }); });

  await assert.rejects(() => growth.prepareOutreach('bob', {
    message: '我来跟进你的作品集', reason: '测试跨 Bot', basisProfileId: profile.id, earliestAt: '2027-01-04T01:50:00.000Z', expiresAt: '2027-01-06T01:50:00.000Z',
  }), /belongs to this Bot|active item/);
  assert.match(growth.renderPromptSync('alice'), new RegExp(firstIdEscape(profile.id)));
  const first = await growth.prepareOutreach('alice', {
    message: '作品集里最想先讲的是哪一页？我可以帮你把那一页打磨到能直接给别人看。',
    reason: '用户明确给了周五前的目标，先提供一个低门槛的下一步', basisProfileId: profile.id,
    earliestAt: '2027-01-04T01:35:00.000Z', expiresAt: '2027-01-06T01:35:00.000Z',
  });
  assert.equal(first.status, 'pending');
  assert.match(growth.renderPromptSync('alice'), /pending for/);
  assert.deepEqual(await growth.tick(), []);
  setNow('2027-01-04T01:35:00.000Z');
  const sent = await growth.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 'sent');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].botId, 'alice');
  assert.equal(delivered[0].offer.status, 'delivering');
  assert.equal((await growth.read('alice')).outreach.offers[0].status, 'sent');

  await growth.prepareOutreach('alice', {
    message: '面试前要不要一起过一遍你的开场介绍？', reason: '用户在准备面试，某个更临近的时间点更合适', basisProfileId: profile.id,
    earliestAt: '2027-01-04T01:40:00.000Z', expiresAt: '2027-01-07T01:40:00.000Z',
  });
  setNow('2027-01-04T02:30:00.000Z'); // 55 minutes after delivery: inside one-hour gap
  assert.deepEqual(await growth.tick(), []);
  setNow('2027-01-04T03:00:00.000Z'); // gap passed, but already one proactive message today in Shanghai
  assert.deepEqual(await growth.tick(), []);
  setNow('2027-01-05T01:40:00.000Z');
  assert.equal((await growth.tick())[0].status, 'sent');
  assert.equal(delivered.length, 2);

  await growth.prepareOutreach('alice', {
    message: '上次聊到的转岗面试后来怎么样了？有需要我可以继续帮你准备。', reason: '用户明确谈到正在进行的面试', basisProfileId: profile.id,
    earliestAt: '2027-01-05T02:00:00.000Z', expiresAt: '2027-01-07T02:00:00.000Z',
  });
  await growth.controlOutreach('alice', { action: 'pause', reason: '用户说最近先不要主动发消息' });
  assert.match(growth.renderPromptSync('alice'), /PAUSED by the user/);
  setNow('2027-01-06T02:00:00.000Z');
  assert.deepEqual(await growth.tick(), []);
  assert.equal(delivered.length, 2);
  await assert.rejects(() => growth.prepareOutreach('alice', { message: '不该入队', reason: '暂停时仍尝试', basisProfileId: profile.id }), /paused/);
  await growth.controlOutreach('alice', { action: 'resume' });
  setNow('2027-01-06T02:01:00.000Z');
  assert.equal((await growth.tick())[0].status, 'sent');
  assert.equal(delivered.length, 3);
});

function firstIdEscape(id) { return id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

test('quiet hours wrap midnight in the configured zone; expired and ambiguous sends never retry automatically', async (t) => {
  assert.equal(isQuietAt(new Date('2027-01-04T14:30:00Z'), '22:00', '08:00', 'Asia/Shanghai'), true); // 22:30 local
  assert.equal(isQuietAt(new Date('2027-01-04T00:30:00Z'), '22:00', '08:00', 'Asia/Shanghai'), false); // 08:30 local
  assert.equal(isQuietAt(new Date('2027-01-04T23:30:00Z'), '22:00', '08:00', 'Asia/Shanghai'), true); // 07:30 local
  assert.equal(isQuietAt(new Date('2027-01-05T00:00:00Z'), '22:00', '08:00', 'Asia/Shanghai'), false); // 08:00 local
  assert.throws(() => resolveGrowthConfig({ timeZone: 'Mars/Olympus' }), /valid IANA/);
  assert.throws(() => resolveGrowthConfig({ quietStart: '25:90' }), /HH:MM/);
  const { growth, setNow } = await makeService(t, { minGapHours: 1, maxPerDay: 3 });
  const profile = await growth.observeProfile('alice', { category: 'goal', basis: 'stated', text: '面试准备' });
  let calls = 0;
  let fail = true;
  growth.setDeliverer(async () => { calls += 1; if (fail) throw new Error('IM gateway offline'); });
  await growth.prepareOutreach('alice', { message: '你上次提到的面试准备，现在需要我帮你过一遍吗？', reason: '到约定时间提供帮助', basisProfileId: profile.id, earliestAt: '2027-01-04T14:30:00.000Z', expiresAt: '2027-01-06T14:30:00.000Z' });
  setNow('2027-01-04T14:30:00.000Z'); // quiet at 22:30 local
  assert.deepEqual(await growth.tick(), []);
  setNow('2027-01-05T00:00:00.000Z'); // 08:00 local, no longer quiet
  fail = false;
  assert.equal((await growth.tick())[0].status, 'sent');
  await growth.prepareOutreach('alice', { message: '要不要在面试前一天做一次五分钟模拟？', reason: '训练更有助于下一步', basisProfileId: profile.id, earliestAt: '2027-01-05T01:00:00.000Z', expiresAt: '2027-01-07T01:00:00.000Z' });
  setNow('2027-01-05T01:01:00.000Z');
  fail = true;
  let result = await growth.tick();
  assert.equal(result[0].status, 'uncertain');
  let failedItem = (await growth.read('alice')).outreach.offers.at(-1);
  assert.equal(failedItem.status, 'uncertain'); assert.equal(failedItem.attempts, 1); assert.match(failedItem.lastError, /IM gateway offline/);
  assert.deepEqual(await growth.tick(), []);
  result = await growth.tick();
  failedItem = (await growth.read('alice')).outreach.offers.at(-1);
  assert.equal(failedItem.status, 'uncertain'); assert.equal(failedItem.attempts, 1); assert.equal(calls, 2);
  assert.equal(failedItem.sentAt, null);
  assert.throws(() => growth.prepareOutreach('alice', { message: '不要发送', reason: '过期边界', basisProfileId: profile.id, earliestAt: '2027-01-05T04:00:00.000Z', expiresAt: '2027-01-05T03:59:00.000Z' }), /after earliestAt/);
  const expires = await growth.prepareOutreach('alice', { message: '这条会先过期', reason: '过期不应投递', basisProfileId: profile.id, earliestAt: '2027-01-05T04:00:00.000Z', expiresAt: '2027-01-05T04:05:00.000Z' });
  setNow('2027-01-05T04:06:00.000Z');
  assert.deepEqual(await growth.tick(), []);
  assert.equal((await growth.read('alice')).outreach.offers.find((item) => item.id === expires.id).status, 'expired');
  assert.equal(calls, 2);
});

function fakeCtx() {
  return {
    tools: { registered: new Map(), register(tool) { this.registered.set(tool.name, tool); return () => this.registered.delete(tool.name); } },
    systemPrompt: { context(entry) { this.entry = entry; return () => { this.entry = null; }; } },
    logger,
  };
}

test('growth tools inherit Bot binding, scheduled delivery uses the host adapter, and private prompt remains bounded', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-growth-tool-'));
  let now = Date.parse('2027-01-04T01:30:00.000Z');
  const clock = () => new Date(now);
  const store = new MemoryStore({ root, clock });
  const ctx = fakeCtx();
  const config = resolveConfig({
    storeRoot: root,
    bots: [{ id: 'alice', charter: 'You are Alice.' }, { id: 'bob', charter: 'You are Bob.' }],
    bindings: { 'session-alice': 'alice', 'session-bob': 'bob' },
    growth: { minGapHours: 1, maxPerDay: 1, maxPromptChars: 1600, timeZone: 'Asia/Shanghai' },
    context: { autoLoadPrivateMemories: true, autoLoadGrowthDetails: true },
  });
  const core = new BotCore({ ctx, config, store, clock, logger }).start();
  t.after(() => { core.dispose(); });
  const call = (name, session, args) => ctx.tools.registered.get(name).execute(args, { agent: { session: { id: session } }, callId: 'test' });
  await assert.rejects(() => call('bot_growth_profile_observe', 'unbound', { text: '一段偏好', category: 'preference', basis: 'stated' }), /only in a session bound/);
  const observed = await call('bot_growth_profile_observe', 'session-alice', { text: '喜欢先看结论再展开细节', category: 'communication', basis: 'stated' });
  assert.equal(observed.ok, true);
  assert.equal(observed.item.source.sessionId, 'session-alice');
  await assert.rejects(() => call('bot_growth_profile_revise', 'session-bob', { profileId: observed.item.id, text: '篡改' }), /belongs to this Bot/);
  const prompt = core.renderBotContext('session-alice');
  assert.match(prompt, /喜欢先看结论/);
  assert.equal(core.renderBotContext('session-bob').includes('喜欢先看结论'), false);
  assert.ok(prompt.length < 3000);
  const originalBudget = core.growth.config.maxPromptChars;
  core.growth.config.maxPromptChars = 400;
  const tight = core.growth.renderPromptSync('alice');
  core.growth.config.maxPromptChars = originalBudget;
  assert.ok(tight.length <= 400, 'the configured budget bounds the entire growth block');
  assert.match(tight, /^## Private growth: alice|^\n## Private growth: alice/);
  const prepared = await call('bot_growth_outreach_prepare', 'session-alice', { message: '你上次说要整理面试作品集，需要我先帮你挑一页吗？', reason: '延续用户明确目标', basisProfileId: observed.item.id, earliestAt: '2027-01-04T01:40:00.000Z', expiresAt: '2027-01-06T01:40:00.000Z' });
  assert.equal(prepared.ok, true);
  const deliveries = [];
  core.setOutreachDeliverer(async ({ bot }, offer) => deliveries.push({ bot: bot.id, message: offer.message }));
  now = Date.parse('2027-01-04T01:40:00.000Z');
  const sent = await core.growth.tick();
  assert.equal(sent[0].status, 'sent');
  assert.deepEqual(deliveries, [{ bot: 'alice', message: prepared.offer.message }]);
  const paused = await call('bot_growth_outreach_control', 'session-alice', { action: 'pause', reason: '先别主动联系我' });
  assert.equal(paused.muted, true);
  const state = await store.read('alice');
  assert.equal(state.memories.length, 0, 'growth never creates ordinary memories behind the user\'s back');
  assert.equal(state.growth.profile.length, 1);
  assert.deepEqual((await core.growth.read('bob')).profile, []);
  core.dispose();
});

test('user profile has an independent character budget like Hermes USER.md', async (t) => {
  assert.equal(resolveGrowthConfig({}).maxProfileChars, 1375);
  const { growth } = await makeService(t, { maxProfileChars: 400 });
  assert.equal(growth.config.maxProfileChars, 400);
  const first = await growth.observeProfile('alice', {
    text: '甲'.repeat(150), category: 'preference', basis: 'stated', evidence: '用户明确表达',
  });
  const second = await growth.observeProfile('alice', {
    text: '乙'.repeat(150), category: 'goal', basis: 'stated', evidence: '用户明确表达',
  });
  assert.ok(first.id && second.id);
  await assert.rejects(() => growth.observeProfile('alice', {
    text: '丙'.repeat(120), category: 'boundary', basis: 'stated', evidence: '用户明确表达',
  }), /Active user profile is full/);
  await assert.rejects(() => growth.reviseProfile('alice', {
    profileId: first.id, text: '甲'.repeat(260),
  }), /Active user profile is full/);
  const revised = await growth.reviseProfile('alice', { profileId: first.id, text: '甲'.repeat(120) });
  assert.equal(revised.text.length, 120);
  assert.deepEqual((await growth.read('alice')).profile.map((item) => item.text.length), [120, 150]);
});

test('legacy automatic profile entries are demoted to unverified hypotheses until re-grounded', async (t) => {
  const { growth } = await makeService(t, { maxProfileChars: 1375 });
  const legacy = await growth.observeProfile('alice', {
    text: 'A legacy summary claimed a user preference.', category: 'preference', basis: 'stated',
    evidence: 'A curator paraphrase rather than an exact user quote.',
  }, { channel: 'growth-auto-review', origin: 'model-authored-due-profile' });
  assert.equal(legacy.basis, 'stated');
  const migrated = await growth.read('alice');
  assert.equal(migrated.profile[0].basis, 'inferred');
  assert.equal(migrated.profile[0].confidence, 0.6);
  assert.equal(migrated.profile[0].source.origin, 'legacy-unverified-auto-profile');
  await growth.noteTurn('alice');
  assert.equal((await growth.read('alice')).profile[0].source.origin, 'legacy-unverified-auto-profile');
  const revised = await growth.reviseProfile('alice', {
    profileId: legacy.id, basis: 'stated', confidence: 1, evidence: 'u',
  });
  assert.equal(revised.basis, 'stated');
  assert.equal(revised.confidence, 1);
});

test('private shared moments and tentative lessons stay per-Bot, evidence-bound, reviewable and forgettable', async (t) => {
  const { growth, setNow } = await makeService(t, { reflectEveryTurns: 3, maxPromptChars: 6000 });
  assert.equal((await growth.read('alice')).schema, 2);
  const moment = await growth.recordMoment('alice', {
    title: '一起挑雨天歌单',
    detail: '周六晚上我们给雨天歌单加了第一首歌，并约好下次一起补两首。',
    meaning: '她似乎喜欢有延续感的小计划',
  }, { sessionId: 's-alice', channel: 'native' });
  assert.equal(moment.status, 'active');
  const duplicate = await growth.recordMoment('alice', { title: moment.title, detail: moment.detail });
  assert.equal(duplicate.id, moment.id, 'repeating the same observation is not a new moment');
  const bobMoment = await growth.recordMoment('bob', { title: 'Bob 的独立片刻', detail: '只属于 Bob 的记录' });
  assert.notEqual(bobMoment.id, moment.id);
  await assert.rejects(() => growth.reviseMoment('bob', { momentId: moment.id, title: '篡改' }), /belongs to this Bot/);
  assert.throws(() => growth.reviseMoment('alice', { momentId: moment.id }), /No shared moment change/);
  const revisedMoment = await growth.reviseMoment('alice', { momentId: moment.id, detail: '周六晚上我们给雨天歌单加了第一首《雨爱》，约好下次再补两首。' });
  assert.match(revisedMoment.detail, /雨爱/);

  let prompt = growth.renderPromptSync('alice');
  assert.match(prompt, /Private shared moments/);
  assert.match(prompt, /一起挑雨天歌单/);
  assert.match(prompt, /雨爱/);
  assert.match(prompt, /tentative note/);
  assert.equal(prompt.includes(bobMoment.detail), false);
  assert.doesNotMatch(prompt, /Growth checkpoint due/);
  await growth.noteTurn('alice');
  await growth.noteTurn('alice');
  assert.equal((await growth.noteTurn('alice')).due, true);
  prompt = growth.renderPromptSync('alice');
  assert.match(prompt, /Growth checkpoint due/);
  assert.match(prompt, /Never invent a lesson or diary entry/);

  const reflection = await growth.recordReflection('alice', {
    trigger: 'user-feedback',
    situation: '她说今天有点累，我一开始马上给了三条效率建议。',
    response: '我停下建议，先问她更想被陪着聊一会儿，还是想一起拆一件小事。',
    outcome: '她说先随便聊两句更舒服，后来主动提了想解决的那件事。',
    lesson: '她喊累时先问想被陪着还是想听建议，再决定给不给方案。',
  }, { sessionId: 's-alice', channel: 'native' });
  assert.equal(reflection.status, 'learning');
  let state = await growth.read('alice');
  assert.equal(state.review.totalTurns, 3);
  assert.equal(state.review.turnsSinceReflection, 0);
  assert.equal(state.review.totalReflections, 1);
  assert.equal(state.review.lastReflectionAt, state.reflections[0].createdAt);
  prompt = growth.renderPromptSync('alice');
  assert.doesNotMatch(prompt, /Growth checkpoint due/);
  assert.match(prompt, /### Tentative lessons/);
  assert.match(prompt, /先问想被陪着还是想听建议/);
  assert.match(prompt, /You own this growth: no user approval is needed/);
  assert.equal(prompt.includes('Bob 的独立片刻'), false);
  const trialOutcome = '下一晚她再说累，我先问想怎么被陪着；她说坐一会儿听她碎碎念就很好，还主动接上了昨晚的话题。';
  await assert.rejects(() => growth.confirmReflection('bob', { reflectionId: reflection.id, trialOutcome }), /belongs to this Bot/);
  assert.throws(() => growth.confirmReflection('alice', { reflectionId: reflection.id }), /trialOutcome must be a string/);
  await assert.rejects(() => growth.confirmReflection('alice', { reflectionId: reflection.id, trialOutcome: `  ${reflection.outcome}  ` }), /later real attempt/);
  const confirmed = await growth.confirmReflection('alice', { reflectionId: reflection.id, trialOutcome });
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.confirmedBy, 'self-review');
  assert.equal(confirmed.trials.length, 1);
  assert.equal(confirmed.trials[0].outcome, trialOutcome);
  prompt = growth.renderPromptSync('alice');
  assert.match(prompt, /### Self-adopted practices/);
  assert.doesNotMatch(prompt, /### Tentative lessons/);
  const revised = await growth.reviseReflection('alice', { reflectionId: reflection.id, lesson: '她喊累时先安静陪着，不急着问问题或给建议。' });
  assert.equal(revised.status, 'learning', 'a changed lesson must be validated again');
  assert.equal(revised.confirmedAt, null);
  assert.equal(revised.confirmedBy, null);
  assert.deepEqual(revised.trials, [], 'a changed lesson has not been tested yet');
  prompt = growth.renderPromptSync('alice');
  assert.match(prompt, /### Tentative lessons/);
  assert.match(prompt, /先安静陪着/);
  assert.equal(prompt.includes('先问想被陪着还是想听建议'), false, 'the replaced practice is not active context');
  const dismissed = await growth.dismissReflection('alice', { reflectionId: reflection.id, reason: '用户说这次是例外' });
  assert.equal(dismissed.status, 'dismissed');
  assert.equal(growth.renderPromptSync('alice').includes('先安静陪着'), false);
  await assert.rejects(() => growth.reviseReflection('alice', { reflectionId: reflection.id, lesson: '不能复活' }), /Dismissed reflections/);

  const noLesson = await growth.recordReflection('alice', { situation: '普通的一餐', response: '正常聊了吃什么', outcome: '没有特别反馈' });
  assert.equal(noLesson.status, 'open');
  await assert.rejects(() => growth.confirmReflection('alice', { reflectionId: noLesson.id, trialOutcome: '后来我又试了一次' }), /tentative lesson/);
  assert.throws(() => growth.recordReflection('alice', {
    situation: '不该保存', response: '拒绝', outcome: '拒绝', lesson: 'api_key=not-a-real-credential-1234567890',
  }), /credential material/);

  await growth.forgetMoment('alice', { momentId: moment.id, reason: '用户要求不要再提这个片刻' });
  state = await growth.read('alice');
  assert.equal(state.moments.find((item) => item.id === moment.id).status, 'forgotten');
  prompt = growth.renderPromptSync('alice');
  assert.equal(prompt.includes('一起挑雨天歌单'), false);
  assert.equal(prompt.includes('雨爱'), false);
  assert.equal(state.logs.find((entry) => entry.action === 'forget' && entry.targetId === moment.id).reason, '用户要求不要再提这个片刻');
  assert.ok(prompt.length <= 6000);
  setNow('2027-01-04T03:00:00.000Z');
});

test('legacy growth schema upgrades in memory and persists on the next real write', async (t) => {
  const { growth, store } = await makeService(t);
  await store.mutate('alice', (draft) => {
    draft.growth = {
      schema: 1, profile: [], persona: [], logs: [],
      outreach: { muted: false, muteReason: null, mutedAt: null, lastSentAt: null, offers: [] },
    };
    return { changed: true, result: null };
  });
  const upgraded = await growth.read('alice');
  assert.equal(upgraded.schema, 2);
  assert.deepEqual(upgraded.moments, []);
  assert.deepEqual(upgraded.reflections, []);
  assert.equal(upgraded.review.turnsSinceReflection, 0);
  await growth.noteTurn('alice');
  const persisted = (await store.read('alice')).growth;
  assert.equal(persisted.schema, 2);
  assert.equal(persisted.review.totalTurns, 1);
  assert.deepEqual(persisted.moments, []);
  await store.mutate('alice', (draft) => {
    draft.growth = { schema: 2, profile: [], persona: [], logs: [], outreach: { offers: [] } };
    return { changed: true, result: null };
  });
  await assert.rejects(() => growth.read('alice'), /Invalid Bot growth file/);
});
