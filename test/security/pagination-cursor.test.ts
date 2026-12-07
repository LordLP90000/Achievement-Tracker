import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeCursor } from '../../src/platform/http/pagination.ts';
import { startAccountsApp, type AccountsApp } from '../helpers/accounts-app.ts';
import { contractInject } from '../helpers/contract.ts';
import { bearer, goalUser, type GoalUser } from '../helpers/goals.ts';

const TODAY = '2026-10-29'; // in Europe/Zurich, the day of the app's fake clock
const YESTERDAY = '2026-10-28';
const QUEST = { title: 'Quest', type: 'one_time', size: 'M' };

type Response = Awaited<ReturnType<typeof contractInject>>;

interface Resource {
  readonly id: string;
  readonly version?: number;
  readonly check_in?: Resource;
}

interface Page {
  readonly items: Resource[];
  readonly next_cursor: string | null;
}

/** One user's own list of an operation that takes a cursor. */
interface OwnList {
  /** Adds a row at the clock's time and answers its ID. */
  add(): Promise<string>;
  read(query?: string): Promise<Response>;
}

/** A position as `encodeCursor` writes it; the tampered cursors differ from its cursor in one respect each. */
const POSITION = { t: '2026-10-29T12:00:00.000Z', i: '6f1c2a9e-8b3d-4c5f-9a7e-2d4b6c8e0f1a' };
const cursorOf = (content: unknown): string =>
  Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)).toString('base64url');
const UNTAMPERED = cursorOf(POSITION);

/**
 * The first and the last decode to POSITION itself (Node skips the dot and JSON the spaces): only the pattern of the
 * query parameter refuses them. The others are within the pattern and refused by what they decode to.
 */
const TAMPERED: readonly (readonly [what: string, cursor: string])[] = [
  ['holds a character outside base64url', `${UNTAMPERED}.`],
  ['is base64url of text that is not JSON', cursorOf(JSON.stringify(POSITION).slice(0, -1))],
  ['names a further key', cursorOf({ ...POSITION, u: '0b9d4e7a-3c1f-4a2b-8d6e-5f7a9c1e3b2d' })],
  ['names a time that is not a canonical instant', cursorOf({ ...POSITION, t: '2026-10-29T12:00:00Z' })],
  ['names an ID that is not a UUID v4', cursorOf({ ...POSITION, i: '6f1c2a9e-8b3d-1c5f-9a7e-2d4b6c8e0f1a' })],
  ['is longer than 200 characters', cursorOf(JSON.stringify(POSITION) + ' '.repeat(76))],
];

/**
 * A pagination cursor is a position `(time, id)` and nothing else: it is not signed and bound to no user (T-14). So
 * whose rows a page holds is the caller's scope alone, whoever the cursor was issued to, and a cursor that this
 * server could not have issued is refused. For every operation of the contract with the `Cursor` parameter.
 */
describe('pagination cursors [T-14]', () => {
  let ctx: AccountsApp;

  const created = async (user: GoalUser, url: string, body: unknown): Promise<Resource> => {
    const response = await ctx.post(url, body, { ...bearer(user.token), 'idempotency-key': randomUUID() });
    if (response.statusCode !== 201) throw new Error(`POST ${url} answered ${String(response.statusCode)}`);
    return response.json<Resource>();
  };
  const get = (user: GoalUser, url: string) =>
    contractInject(ctx.app, { method: 'GET', url, headers: bearer(user.token) });
  const withCursor = (cursor: string) => `?cursor=${encodeURIComponent(cursor)}`;

  /** A new list of the user per operation: all achievements, the check-ins of a quest, the gambles of an achievement. */
  const OPERATIONS: Readonly<Record<string, (user: GoalUser) => Promise<OwnList>>> = {
    listAchievements: (user) =>
      Promise.resolve({
        add: async () => (await created(user, '/v1/achievements', { title: 'Goal' })).id,
        read: (query = '') => get(user, `/v1/achievements${query}`),
      }),

    listCheckIns: async (user) => {
      const achievement = await created(user, '/v1/achievements', { title: 'Goal' });
      const quest = await created(user, `/v1/achievements/${achievement.id}/quests`, QUEST);
      const url = `/v1/quests/${quest.id}/check-ins`;
      return {
        // A back-dated check-in never counts (R-CHK-04): the quest stays open for the next one.
        add: async () => (await created(user, url, { local_date: YESTERDAY })).check_in?.id ?? '',
        read: (query = '') => get(user, `${url}${query}`),
      };
    },

    listGambles: async (user) => {
      const earning = await created(user, '/v1/achievements', { title: 'Earns XP' });
      // Stays open, so that the achievement never completes and takes new quests.
      await created(user, `/v1/achievements/${earning.id}/quests`, QUEST);
      const staked = await created(user, '/v1/achievements', { title: 'Staked', target_date: '2026-11-30' });
      const url = `/v1/achievements/${staked.id}`;
      const setStatus = async (status: 'paused' | 'active') => {
        const { version } = (await get(user, url)).json<Resource>();
        const response = await contractInject(ctx.app, {
          method: 'PATCH',
          url,
          headers: { ...bearer(user.token), 'content-type': 'application/json', 'if-match': `"${String(version)}"` },
          payload: JSON.stringify({ status }),
        });
        if (response.statusCode !== 200) throw new Error(`PATCH ${url} answered ${String(response.statusCode)}`);
      };
      let placed = 0;
      return {
        add: async () => {
          // One pending gamble per user (Q-31): a pause loses it, and the attempt after it may be staked on again.
          if (placed > 0) {
            await setStatus('paused');
            await setStatus('active');
          }
          // A stake is the XP above the level's threshold, and a loss takes it: every gamble needs XP earned anew.
          const quest = await created(user, `/v1/achievements/${earning.id}/quests`, QUEST);
          await created(user, `/v1/quests/${quest.id}/check-ins`, { local_date: TODAY });
          placed += 1;
          return (await created(user, `${url}/gambles`, {})).id;
        },
        read: (query = '') => get(user, `${url}/gambles${query}`),
      };
    },
  };
  const operations = Object.entries(OPERATIONS);

  beforeAll(async () => {
    ctx = await startAccountsApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  it.each(operations)('%s: a cursor from A’s list gives B the rows of B after its position', async (_name, open) => {
    const a = await goalUser(ctx);
    const b = await goalUser(ctx);
    const [listOfA, listOfB] = [await open(a), await open(b)];
    const names = new Map<string, string>();
    // Oldest first B1 A1 B2 A2 B3 A3, cursor at A2: without B's scope the page would hold A1, without the position B3.
    for (const round of [1, 2, 3]) {
      names.set(await listOfB.add(), `B${String(round)}`);
      ctx.clock.advance({ milliseconds: 1 });
      names.set(await listOfA.add(), `A${String(round)}`);
      ctx.clock.advance({ milliseconds: 1 });
    }
    const nameOf = (id: string | undefined) => names.get(id ?? '') ?? id;
    const rowsOf = (response: Response) => (response.json<Partial<Page>>().items ?? []).map((item) => nameOf(item.id));

    const pageOfA = await listOfA.read('?limit=2');
    const cursor = pageOfA.json<Page>().next_cursor ?? '';
    const restOfA = await listOfA.read(withCursor(cursor));
    const pageOfB = await listOfB.read(withCursor(cursor));

    expect({
      pageOfA: rowsOf(pageOfA),
      cursorAt: nameOf(decodeCursor(cursor)?.id),
      restOfA: rowsOf(restOfA),
      statusOfB: pageOfB.statusCode,
      pageOfB: rowsOf(pageOfB),
      nextOfB: pageOfB.json<Partial<Page>>().next_cursor,
    }).toEqual({
      pageOfA: ['A3', 'A2'],
      cursorAt: 'A2',
      restOfA: ['A1'],
      statusOfB: 200,
      pageOfB: ['B2', 'B1'],
      nextOfB: null,
    });
  });

  describe.each(operations)('%s', (_name, open) => {
    let list: OwnList;

    beforeAll(async () => {
      list = await open(await goalUser(ctx));
    });

    it.each(TAMPERED)('refuses a cursor that %s with 400', async (_what, cursor) => {
      const untampered = await list.read(withCursor(UNTAMPERED));
      const refused = await list.read(withCursor(cursor));

      expect(untampered.statusCode).toBe(200);
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({
        type: 'urn:questline:problem:validation',
        status: 400,
        errors: [{ pointer: '/cursor' }],
      });
    });
  });
});
