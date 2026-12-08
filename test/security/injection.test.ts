import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startAccountsApp, TEST_PASSWORD, type AccountsApp } from '../helpers/accounts-app.ts';
import { contractInject } from '../helpers/contract.ts';
import { bearer, createAchievement, goalUser } from '../helpers/goals.ts';
import { assert, register, type CreationOptions, type RequestOptions } from '../helpers/software-authenticator.ts';
import { totpCode } from '../helpers/totp.ts';

/** SQL meta-characters in user input (33 characters: within every field's length limit but a unit's). */
const META = `'); DROP TABLE users;-- "\\ %_$1:n`;
/** The same within a target's unit (20 characters). */
const SHORT_META = `';DROP TABLE x;--%_\\`;
const ORIGIN = 'https://questline.test';

interface TokenPair {
  readonly access_token: string;
}

/**
 * Every query is parameterized (ADR-0003; ESLint bans string-built SQL): meta-characters in a field are data and
 * come back unchanged (T-03, R-IN-02), in the account's fields, in those of its sign-in methods and sessions and in
 * every goal-content field, created or updated. A password comes back as one that the account accepts.
 */
describe('SQL meta-characters [T-03, R-IN-02]', () => {
  let ctx: AccountsApp;

  beforeAll(async () => {
    ctx = await startAccountsApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('keeps them as data in the address, the password, the device label and the nickname', async () => {
    const email = `o'hara-${randomUUID().slice(0, 8)}@example.test`;
    const password = `pass'word"; DROP TABLE sessions; --`;
    const registered = await ctx.post('/v1/auth/register', {
      email,
      password,
      privacy_policy_version: '2026-10-01',
      age_confirmed: true,
    });
    expect(registered.statusCode).toBe(202);
    const token = (await ctx.emails()).find((queued) => queued.payload.to === email)?.payload.token ?? '';
    expect((await ctx.post('/v1/auth/verify-email', { token })).statusCode).toBe(204);
    const login = await ctx.post('/v1/auth/login', { email, password, client: 'ios', device_label: META });
    expect(login.statusCode).toBe(200);
    const headers = { authorization: `Bearer ${login.json<TokenPair>().access_token}` };

    const current = await contractInject(ctx.app, { method: 'GET', url: '/v1/me', headers });
    const patched = await contractInject(ctx.app, {
      method: 'PATCH',
      url: '/v1/me',
      headers: { ...headers, 'content-type': 'application/json', 'if-match': String(current.headers.etag) },
      payload: JSON.stringify({ nickname: META }),
    });
    const sessions = await contractInject(ctx.app, { method: 'GET', url: '/v1/me/sessions', headers });
    const [changedTo, resetTo] = [`new'pass"; DROP TABLE users; --`, `reset'pass"; DROP TABLE users; --`];
    const stepUp = await ctx.post('/v1/auth/reauth', { password }, headers);
    const change = await ctx.post('/v1/me/password', { current_password: password, new_password: changedTo }, headers);
    const afterChange = await ctx.post('/v1/auth/login', { email, password: changedTo, client: 'ios' });
    await ctx.post('/v1/auth/password/forgot', { email });
    const link = (await ctx.emails()).findLast((queued) => queued.payload.to === email);
    const reset = await ctx.post('/v1/auth/password/reset', { token: link?.payload.token, new_password: resetTo });
    const afterReset = await ctx.post('/v1/auth/login', { email, password: resetTo, client: 'ios' });

    expect(patched.json()).toMatchObject({ email, nickname: META });
    expect(sessions.json<{ items: { device_label: string | null }[] }>().items).toEqual([
      expect.objectContaining({ device_label: META }),
    ]);
    expect([stepUp.statusCode, change.statusCode, afterChange.statusCode]).toEqual([204, 204, 200]);
    expect(link?.template).toBe('password_reset');
    expect([reset.statusCode, afterReset.statusCode]).toEqual([204, 200]);
    const tables = await ctx.admin.sql<{ count: number }[]>`
      select count(*)::int as count from information_schema.tables
      where table_schema = 'public' and table_name in ('users', 'sessions')`;
    expect(tables[0]?.count).toBe(2);
  });

  it('keeps them as data in every goal-content field: achievement, quest, target unit, check-in note', async () => {
    const user = await goalUser(ctx);
    const headers = (key = true) => ({ ...bearer(user.token), ...(key ? { 'idempotency-key': randomUUID() } : {}) });
    const created = await createAchievement(ctx, user.token, {
      title: META,
      description: META,
      motivation: META,
      category: META,
    });
    const achievementId = created.json<{ id: string }>().id;
    const quest = await ctx.post(
      `/v1/achievements/${achievementId}/quests`,
      {
        title: META,
        notes: META,
        type: 'target',
        size: 'M',
        target: { start_value: '0', target_value: '10', unit: SHORT_META },
      },
      headers(),
    );
    const questId = quest.json<{ id: string }>().id;
    const checkIn = await ctx.post(
      `/v1/quests/${questId}/check-ins`,
      { local_date: '2026-10-29', value: '1', note: META },
      headers(),
    );
    const get = async (url: string) =>
      (await contractInject(ctx.app, { method: 'GET', url, headers: headers(false) })).json<Record<string, unknown>>();

    expect([created.statusCode, quest.statusCode, checkIn.statusCode]).toEqual([201, 201, 201]);
    expect(await get(`/v1/achievements/${achievementId}`)).toMatchObject({
      title: META,
      description: META,
      motivation: META,
      category: META,
    });
    expect(await get(`/v1/quests/${questId}`)).toMatchObject({
      title: META,
      notes: META,
      target: { unit: SHORT_META },
    });
    expect((await get(`/v1/quests/${questId}/check-ins`))['items']).toEqual([expect.objectContaining({ note: META })]);
    const tables = await ctx.admin.sql<{ count: number }[]>`
      select count(*)::int as count from information_schema.tables
      where table_schema = 'public' and table_name in ('users', 'achievements', 'quests', 'check_ins', 'xp_events')`;
    expect(tables[0]?.count).toBe(5);
  });

  it('keeps them as data in a passkey’s name and in the device label of the two other sign-ins', async () => {
    const user = await goalUser(ctx, { consent: false });
    const headers = bearer(user.token);
    const call = (method: 'GET' | 'POST', url: string) => contractInject(ctx.app, { method, url, headers });
    const creation = (await call('POST', '/v1/me/passkeys/options')).json<CreationOptions>();
    const { credential, passkey } = register(creation, { origin: ORIGIN });
    const registered = await ctx.post('/v1/me/passkeys', { credential, name: META }, headers);
    const request = await contractInject(ctx.app, { method: 'POST', url: '/v1/auth/passkey/options' });
    await ctx.post('/v1/auth/passkey/login', {
      credential: assert(passkey, request.json<RequestOptions>(), { origin: ORIGIN }),
      client: 'android',
      device_label: META,
    });
    const { secret } = (await call('POST', '/v1/me/totp')).json<{ secret: string }>();
    await ctx.post('/v1/me/totp/confirm', { code: totpCode(secret, ctx.clock.now()) }, headers);
    ctx.clock.advance({ seconds: 30 });
    const firstStep = await ctx.post('/v1/auth/login', { email: user.email, password: TEST_PASSWORD, client: 'ios' });
    await ctx.post('/v1/auth/login/second-factor', {
      second_factor_token: firstStep.json<{ second_factor_token: string }>().second_factor_token,
      totp_code: totpCode(secret, ctx.clock.now()),
      client: 'ios',
      device_label: META,
    });
    const passkeys = (await call('GET', '/v1/me/passkeys')).json<{ items: { name: string | null }[] }>();
    const sessions = (await call('GET', '/v1/me/sessions')).json<{ items: Record<string, unknown>[] }>();

    expect(registered.json()).toMatchObject({ name: META });
    expect(passkeys.items).toEqual([expect.objectContaining({ name: META })]);
    expect(sessions.items).toHaveLength(3);
    const labels = sessions.items.map((session) => [session['auth_method'], session['device_label']]);
    expect(Object.fromEntries(labels)).toEqual({ password: null, passkey: META, password_totp: META });
    const tables = await ctx.admin.sql<{ count: number }[]>`
      select count(*)::int as count from information_schema.tables
      where table_schema = 'public' and table_name in ('users', 'sessions', 'passkeys', 'totp_secrets')`;
    expect(tables[0]?.count).toBe(4);
  });

  it('keeps them as data in an update of an achievement, of a quest and of a target’s unit', async () => {
    const user = await goalUser(ctx);
    const created = await createAchievement(ctx, user.token, { title: 'Goal' });
    const achievementUrl = `/v1/achievements/${created.json<{ id: string }>().id}`;
    const quest = await ctx.post(
      `${achievementUrl}/quests`,
      { title: 'Quest', type: 'target', size: 'M', target: { start_value: '0', target_value: '10', unit: 'km' } },
      { ...bearer(user.token), 'idempotency-key': randomUUID() },
    );
    const questUrl = `/v1/quests/${quest.json<{ id: string }>().id}`;
    const get = (url: string) => contractInject(ctx.app, { method: 'GET', url, headers: bearer(user.token) });
    const patch = async (url: string, body: unknown) =>
      contractInject(ctx.app, {
        method: 'PATCH',
        url,
        headers: {
          ...bearer(user.token),
          'content-type': 'application/json',
          'if-match': String((await get(url)).headers.etag),
        },
        payload: JSON.stringify(body),
      });
    const achievementUpdate = { title: META, description: META, motivation: META, category: META };
    const questUpdate = {
      title: META,
      notes: META,
      target: { start_value: '0', target_value: '10', unit: SHORT_META },
    };

    await patch(achievementUrl, achievementUpdate);
    await patch(questUrl, questUpdate);

    expect((await get(achievementUrl)).json()).toMatchObject(achievementUpdate);
    expect((await get(questUrl)).json()).toMatchObject({ ...questUpdate, target: { unit: SHORT_META } });
  });
});
