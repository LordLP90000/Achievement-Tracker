import { describe, expect, it } from 'vitest';
import { resolveRef, spec, specOperations } from '../helpers/openapi.ts';

type Node = Record<string, unknown>;

interface Named {
  readonly kind: 'operation ID' | 'path' | 'parameter' | 'schema' | 'property';
  readonly name: string;
  /** Where the name stands: a route through the contract, or the `$ref` of the schema that holds it. */
  readonly place: string;
}

const GAMBLE_PATH = '/achievements/{achievementId}/gambles';
const GAMBLE_STATUS = { $ref: '#/components/schemas/GambleStatus' };

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);
const show = ({ kind, name, place }: Named): string => `${kind} "${name}" at ${place}`;

const paths = spec['paths'] as Record<string, Node>;
const components = spec['components'] as Record<string, Node>;
const schemas = components['schemas'] as Record<string, Node>;

/**
 * The words of a name, in lower case: split at every character that is not a letter (`_`, `-`, `/`, braces, digits)
 * and at the humps of camelCase. Names are compared word by word, never as substrings: "coffee" holds no "fee".
 */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((word) => word !== '');
}

/**
 * Every operation ID, parameter name and property name at any depth below `node`. With `followed` given, the walk
 * also enters the target of every `$ref` (once each); without it the walk stays in the tree it was given.
 */
function namesBelow(node: unknown, place: string, followed?: Set<string>): Named[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => namesBelow(item, `${place} > ${String(index)}`, followed));
  }
  if (!isNode(node)) return [];

  const found: Named[] = [];
  const { $ref: ref, operationId, name: parameterName } = node;
  if (followed !== undefined && typeof ref === 'string' && !followed.has(ref)) {
    followed.add(ref);
    found.push(...namesBelow(resolveRef(node), ref, followed));
  }
  if (typeof operationId === 'string') found.push({ kind: 'operation ID', name: operationId, place });
  if (typeof parameterName === 'string' && typeof node['in'] === 'string') {
    found.push({ kind: 'parameter', name: parameterName, place });
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && isNode(value)) {
      found.push(...Object.keys(value).map((name): Named => ({ kind: 'property', name, place })));
    }
    found.push(...namesBelow(value, `${place} > ${key}`, followed));
  }
  return found;
}

/** A name that speaks of a gamble: it contains "gambl", or one of its words is the stake. One rule for every name. */
const speaksOfGamble = (name: string): boolean =>
  /gambl/i.test(name) || wordsOf(name).some((word) => ['stake', 'stakes', 'staked'].includes(word));
const namesGamble = ({ name }: Named): boolean => speaksOfGamble(name);

/** The names of the contract: operation IDs, paths, parameters, schemas, and properties at any depth. */
const contractNames: readonly Named[] = [
  ...Object.keys(paths).map((name): Named => ({ kind: 'path', name, place: 'paths' })),
  ...Object.keys(schemas).map((name): Named => ({ kind: 'schema', name, place: 'components > schemas' })),
  ...namesBelow(paths, 'paths'),
  ...namesBelow(components, 'components'),
];

/**
 * Words that name money, a price or a sale, with the plurals and verb forms that are likely names. A name of the
 * contract that has one of them among its words fails the test, unless it is excepted below.
 *
 * Not in the list, because this API uses them for XP and for nothing else: stake, bonus, reward, earn, spend, win,
 * lose. Not in it either, because they have a common second meaning here: order (sorting), plan, store, account,
 * token; and "withdrawn", which is the state of a consent (`withdrawn_at`), while "withdraw" and "withdrawal" are
 * in the list. The list holds the words that R-GMB-05 is about (pay, purchase, price, money and the like) and the
 * nearest other ones: the forms of the verbs, the means of payment, some currencies and three payment providers.
 */
const MONEY_WORDS: ReadonlySet<string> = new Set(
  [
    'pay pays paid paying payable payer payee payment payments payout payouts prepaid',
    'purchase purchases purchased purchasing buy buys buying bought buyer buyers',
    'sell sells selling sold seller sellers sale sales shop cart product products merchant merchants',
    'price prices priced pricing cost costs fee fees tax taxes vat discount discounts coupon coupons voucher vouchers',
    'currency currencies money monetary cash coin coins wallet wallets bank banks premium donation donations',
    'invoice invoices billing bill bills billed charge charges charged checkout receipt receipts',
    'refund refunds refunded subscription subscriptions',
    'iban bic card cards credit credits debit debits deposit deposits balance balances amount amounts',
    'withdraw withdraws withdrawal withdrawals',
    'usd eur chf dollar dollars euro euros cent cents stripe paypal twint',
  ].flatMap((line) => line.split(' ')),
);

/**
 * The names that have a money word and are not about money, each by its exact name and place. Each must still be
 * there, so this list can only shrink: the same word in a new place fails the test.
 */
const MONEY_WORD_EXCEPTIONS: readonly { readonly name: string; readonly reason: string }[] = [
  {
    name: 'property "amount" at components > schemas > ExportXpEvent',
    reason: 'The XP that one event of the XP ledger added or took, in the export (R-PRIV-05): an XpDelta.',
  },
  {
    name: 'operation ID "withdrawConsent" at paths > /me/consents/{type} > delete',
    reason: 'Withdrawing a consent to processing (R-PRIV-04): nothing is paid out.',
  },
];

const namesWithMoneyWord: readonly string[] = contractNames
  .filter(({ name }) => wordsOf(name).some((word) => MONEY_WORDS.has(word)))
  .map(show);

/**
 * What the contract does not offer for gambles. The contract is the whole API: `spec-routes.test.ts` proves that
 * the app registers no route outside it, so an operation that is not here cannot be called.
 */
describe('gambles in the OpenAPI contract: no cancellation, no money [R-GMB-04, R-GMB-05]', () => {
  it('offers two operations for gambles, to list them and to place one [R-GMB-04]', () => {
    const gambleOperations = specOperations
      .filter(({ path, operationId }) => speaksOfGamble(path) || speaksOfGamble(operationId))
      .map(({ method, path, operationId }) => `${method} ${path} ${operationId}`);

    expect(gambleOperations).toEqual([
      'GET /v1/achievements/{achievementId}/gambles listGambles',
      'POST /v1/achievements/{achievementId}/gambles placeGamble',
    ]);
    // Every key of the path item, so that a method which the helper does not list is seen too.
    expect(Object.keys(paths[GAMBLE_PATH] ?? {}).sort()).toEqual(['get', 'parameters', 'post']);
  });

  it('has no path that addresses one gamble and no parameter named for a gamble [R-GMB-04]', () => {
    const gamblePaths = Object.keys(paths).filter((path) => speaksOfGamble(path));
    const pathParameters = Object.keys(paths).flatMap((path) =>
      [...path.matchAll(/\{([^}]+)\}/g)].map((match): Named => ({
        kind: 'parameter',
        name: match[1] ?? '',
        place: path,
      })),
    );
    const declaredParameters = contractNames.filter(({ kind }) => kind === 'parameter');

    expect(gamblePaths).toEqual([GAMBLE_PATH]);
    expect(gamblePaths.filter((path) => !path.endsWith('/gambles'))).toEqual([]);
    expect([...pathParameters, ...declaredParameters].filter(namesGamble).map(show)).toEqual([]);
    // Both lists are filled: the search above looked at the parameters there are.
    expect(pathParameters.map(({ name }) => name)).toContain('achievementId');
    expect(declaredParameters.map(({ name }) => name)).toContain('achievementId');
  });

  it('accepts no gamble field in the request body of any operation [R-GMB-04]', () => {
    const withRequestBody = Object.entries(paths).flatMap(([path, item]) =>
      Object.entries(item)
        .filter((entry): entry is [string, Node] => isNode(entry[1]) && entry[1]['requestBody'] !== undefined)
        .map(([method, operation]) => ({ id: `${String(operation['operationId'])} (${method} ${path})`, operation })),
    );
    const gambleFields = (id: string, node: unknown): string[] =>
      namesBelow(node, 'its own schema', new Set())
        .filter((named) => named.kind === 'property' && namesGamble(named))
        .map((named) => `${id}: ${show(named)}`);

    expect(withRequestBody.flatMap(({ id, operation }) => gambleFields(id, operation['requestBody']))).toEqual([]);
    expect(withRequestBody.length).toBe(specOperations.filter(({ hasRequestBody }) => hasRequestBody).length);
    // The same search does find a gamble's fields where they are: in a response.
    expect(gambleFields('listGambles', paths[GAMBLE_PATH]?.['get'])).toContain(
      'listGambles: property "stake" at #/components/schemas/Gamble',
    );
  });

  it('accepts no property at all in the request body of placeGamble [R-GMB-04]', () => {
    const placeGamble = paths[GAMBLE_PATH]?.['post'] as Node | undefined;

    expect(placeGamble?.['requestBody']).toEqual({
      required: false,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/GamblePlaceRequest' } } },
    });
    expect(schemas['GamblePlaceRequest']).toEqual({
      type: 'object',
      additionalProperties: false,
      description: expect.any(String) as unknown,
    });
  });

  it('knows a gamble as pending, won or lost, with no cancelled state [R-GMB-04]', () => {
    const statusOfGambleSchemas = Object.entries(schemas)
      .filter(
        ([name, schema]) => speaksOfGamble(name) && isNode(schema['properties']) && 'status' in schema['properties'],
      )
      .map(([name, schema]) => [name, (schema['properties'] as Node)['status']]);

    expect(schemas['GambleStatus']).toEqual({ type: 'string', enum: ['pending', 'won', 'lost'] });
    expect(statusOfGambleSchemas).toEqual([
      ['Gamble', GAMBLE_STATUS],
      ['ExportGamble', GAMBLE_STATUS],
    ]);
  });

  it('reads a name word by word, so that "coffee" holds no fee [R-GMB-05]', () => {
    expect(wordsOf('purchaseXP_feeTotal')).toEqual(['purchase', 'xp', 'fee', 'total']);
    expect(wordsOf('/shop/{cartId}/check-out2pay')).toEqual(['shop', 'cart', 'id', 'check', 'out', 'pay']);
    expect(wordsOf('IBANNumber')).toEqual(['iban', 'number']);
    expect(
      ['coffee', 'PayloadTooLarge', 'credentialId', 'display_name']
        .flatMap(wordsOf)
        .filter((word) => MONEY_WORDS.has(word)),
    ).toEqual([]);
  });

  it('has no word for money in any operation ID, path, parameter, schema or property name [R-GMB-05]', () => {
    const excepted = new Set(MONEY_WORD_EXCEPTIONS.map(({ name }) => name));

    expect(namesWithMoneyWord.filter((name) => !excepted.has(name))).toEqual([]);
  });

  it('excepts only names that are still in the contract and still mean what the exception says [R-GMB-05]', () => {
    const amount = (schemas['ExportXpEvent']?.['properties'] as Node | undefined)?.['amount'];

    expect(MONEY_WORD_EXCEPTIONS.map(({ name }) => name).filter((name) => !namesWithMoneyWord.includes(name))).toEqual(
      [],
    );
    expect(amount).toEqual({ $ref: '#/components/schemas/XpDelta' });
  });
});
