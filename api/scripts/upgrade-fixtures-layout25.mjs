/** Re-encode the static layout-19 decoder fixtures for the active layout-25 IDL.
 *
 *   node api/scripts/upgrade-fixtures-layout25.mjs [--check]
 *
 * Offline only: it never contacts an RPC, signs or sends a transaction. Every
 * Dusk-owned account and every Dusk return-data payload in a source fixture is
 * decoded with the archived mainnet-2026-11-19 IDL (dusk or leverage_delegate,
 * by owner), mapped onto the same type in the active IDL and re-encoded:
 *
 *  - same-named fields are copied (widened integers keep their value);
 *  - a layout-19 `X_nad` price becomes `X_e18 = X_nad * 1e9`, which also covers
 *    the concentrated `*_sqrt_price_nad` coordinates (isqrt(price * 1e18));
 *  - fields new in layout 25 are zero, false or the default public key;
 *  - fields removed in layout 25 are dropped;
 *  - `Market.version` is the active MARKET_LAYOUT_VERSION constant.
 *
 * Accounts and logs that named the archived program IDs are re-addressed to
 * the active pin (`protocol/protocol.lock.json`), and the PDAs a test checks
 * (market and futarchy authority, with their stored bumps) are re-derived.
 * The output is a synthetic re-encode of historical inputs: not a live market
 * and not an SBF receipt. `--check` verifies the committed output instead of
 * writing it.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const api = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(api, 'package.json'));
const { BN } = require('@coral-xyz/anchor');
const { IdlCoder } = require('@coral-xyz/anchor/dist/cjs/coder/borsh/idl');
const { PublicKey } = require('@solana/web3.js');

const ARCHIVED_REVISION = 'mainnet-2026-11-19';
const FIXTURES = [
  { source: 'virtual-book-layout19.json', output: 'virtual-book-layout25.json' },
];
const NAD_TO_E18 = 1_000_000_000n;
const check = process.argv.includes('--check');
const protocol = resolve(api, '../protocol');
const fixtures = resolve(api, 'src/tests/fixtures');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A lock and its byte-verified IDLs, keyed by program ID. */
function release(root) {
  const lock = JSON.parse(readFileSync(resolve(root, 'protocol.lock.json'), 'utf8'));
  const programs = Object.fromEntries(lock.programs.map((entry) => {
    const bytes = readFileSync(resolve(root, entry.idl.path.replace(/^protocol\//, '')));
    assert.equal(sha256(bytes), entry.idl.sha256, `${lock.revision} ${entry.name} IDL differs from its lock`);
    const idl = JSON.parse(bytes.toString('utf8'));
    assert.equal(idl.address, entry.programId, `${lock.revision} ${entry.name} IDL address differs from its lock`);
    return [entry.name, { programId: entry.programId, idl }];
  }));
  assert.ok(programs.dusk && programs.leverage_delegate, `${lock.revision} must pin dusk and leverage_delegate`);
  return { lock, programs };
}

const active = release(protocol);
const archived = release(resolve(protocol, 'archive', ARCHIVED_REVISION));
assert.equal(archived.lock.revision, ARCHIVED_REVISION);
assert.notEqual(active.lock.revision, ARCHIVED_REVISION);
const activeDusk = active.programs.dusk;
const layoutVersion = Number(activeDusk.idl.constants.find((row) => row.name === 'MARKET_LAYOUT_VERSION').value);
assert.ok(Number.isSafeInteger(layoutVersion) && layoutVersion > 19);
const sdkVersion = JSON.parse(readFileSync(resolve(api, 'node_modules/@omnipair/dusk-sdk/package.json'), 'utf8')).version;
/** Archived program ID -> the same-named program in the active pin. */
const readdress = new Map(Object.entries(archived.programs).map(([name, row]) => [row.programId, active.programs[name].programId]));

const typeDef = (idl, name) => idl.types.find((row) => row.name === name);
const BIG = new Set(['u64', 'i64', 'u128', 'i128', 'u256', 'i256']);
const SMALL = new Set(['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'f32', 'f64']);
const RANGES = { u8: [0n, 255n], u16: [0n, 65535n], u32: [0n, 2n ** 32n - 1n], u64: [0n, 2n ** 64n - 1n], u128: [0n, 2n ** 128n - 1n],
  i8: [-128n, 127n], i16: [-32768n, 32767n], i32: [-(2n ** 31n), 2n ** 31n - 1n], i64: [-(2n ** 63n), 2n ** 63n - 1n], i128: [-(2n ** 127n), 2n ** 127n - 1n] };
const dropped = new Map();

function defaultValue(idl, type) {
  if (typeof type === 'string') {
    if (type === 'pubkey') return PublicKey.default;
    if (type === 'bool') return false;
    if (type === 'string') return '';
    if (type === 'bytes') return Buffer.alloc(0);
    if (BIG.has(type)) return new BN(0);
    if (SMALL.has(type)) return 0;
    throw new Error(`No default for ${type}`);
  }
  if ('option' in type || 'coption' in type) return null;
  if ('vec' in type) return [];
  if ('array' in type) return Array.from({ length: type.array[1] }, () => defaultValue(idl, type.array[0]));
  if ('defined' in type) {
    const definition = typeDef(idl, type.defined.name).type;
    if (definition.kind === 'enum') return { [definition.variants[0].name]: {} };
    return fields(idl, definition, null);
  }
  throw new Error(`Unsupported IDL type ${JSON.stringify(type)}`);
}

function integer(type, value, at) {
  const result = BigInt(value.toString());
  const range = RANGES[type];
  if (range && (result < range[0] || result > range[1])) throw new Error(`${at} does not fit ${type}`);
  return BIG.has(type) ? new BN(result.toString()) : Number(result);
}

/** Map one decoded layout-19 value of `oldType` onto the layout-25 `newType`.
 * `idls` is the archived and active IDL of the program that owns the value. */
function upgrade(newType, oldType, value, at, idls) {
  if (value === undefined) return defaultValue(idls.to, newType);
  if (typeof newType === 'string') {
    if (newType !== oldType && !((BIG.has(newType) || SMALL.has(newType)) && (BIG.has(oldType) || SMALL.has(oldType))))
      throw new Error(`${at} changed from ${JSON.stringify(oldType)} to ${newType}; no mapping is defined`);
    return BIG.has(newType) || SMALL.has(newType) ? integer(newType, value, at) : value;
  }
  if ('option' in newType) {
    assert.ok(typeof oldType === 'object' && 'option' in oldType, `${at} changed optionality`);
    return value === null ? null : upgrade(newType.option, oldType.option, value, at, idls);
  }
  if ('vec' in newType) {
    assert.ok(typeof oldType === 'object' && 'vec' in oldType, `${at} changed collection kind`);
    return value.map((item, index) => upgrade(newType.vec, oldType.vec, item, `${at}[${index}]`, idls));
  }
  if ('array' in newType) {
    assert.ok(typeof oldType === 'object' && 'array' in oldType && oldType.array[1] === newType.array[1], `${at} changed array shape`);
    return value.map((item, index) => upgrade(newType.array[0], oldType.array[0], item, `${at}[${index}]`, idls));
  }
  if ('defined' in newType) {
    assert.ok(typeof oldType === 'object' && 'defined' in oldType, `${at} changed from ${JSON.stringify(oldType)}`);
    return upgradeDefined(newType.defined.name, oldType.defined.name, value, at, idls);
  }
  throw new Error(`Unsupported IDL type at ${at}`);
}

function fields(newIdl, definition, mapOld) {
  const result = {};
  for (const field of definition.fields ?? []) result[field.name] = mapOld ? mapOld(field) : defaultValue(newIdl, field.type);
  return result;
}

function upgradeDefined(newName, oldName, value, at, idls) {
  const next = typeDef(idls.to, newName)?.type, previous = typeDef(idls.from, oldName)?.type;
  assert.ok(next && previous, `${at}: ${oldName} -> ${newName} is not defined in both IDLs`);
  if (next.kind === 'enum') {
    const [variant] = Object.keys(value);
    const target = next.variants.find((row) => row.name === variant), source = previous.variants.find((row) => row.name === variant);
    assert.ok(target && source, `${at}: enum variant ${variant} no longer exists`);
    if (!target.fields?.length) return { [variant]: {} };
    if (typeof target.fields[0] !== 'object' || !('name' in target.fields[0])) {
      const tuple = value[variant];
      return { [variant]: target.fields.map((type, index) => upgrade(type, source.fields[index], tuple[index], `${at}.${variant}.${index}`, idls)) };
    }
    return { [variant]: upgradeStruct(target, source, value[variant], `${at}.${variant}`, idls) };
  }
  assert.equal(next.kind, 'struct', `${at}: ${newName} is not a struct`);
  return upgradeStruct(next, previous, value, at, idls);
}

function upgradeStruct(next, previous, value, at, idls) {
  const old = new Map((previous.fields ?? []).map((field) => [field.name, field]));
  const used = new Set();
  const result = fields(idls.to, next, (field) => {
    const same = old.get(field.name);
    if (same) { used.add(field.name); return upgrade(field.type, same.type, value[field.name], `${at}.${field.name}`, idls); }
    const nadName = field.name.endsWith('_e18') ? `${field.name.slice(0, -4)}_nad` : null;
    const nad = nadName && old.get(nadName);
    if (nad) {
      assert.equal(field.type, 'u128', `${at}.${field.name} must be a u128 price`);
      assert.ok(BIG.has(nad.type), `${at}.${nadName} must be an unsigned price`);
      used.add(nadName);
      return integer('u128', BigInt(value[nadName].toString()) * NAD_TO_E18, `${at}.${field.name}`);
    }
    return defaultValue(idls.to, field.type);
  });
  for (const name of old.keys()) if (!used.has(name)) dropped.set(`${at.replace(/\[\d+\]/g, '[]')}.${name}`, true);
  return result;
}

const layout = (idl, name) => IdlCoder.typeDefLayout({ typeDef: typeDef(idl, name), types: idl.types });
function decodeExact(idl, name, bytes, at, padded) {
  const coder = layout(idl, name), value = coder.decode(bytes), span = coder.getSpan(bytes);
  assert.ok(span <= bytes.length, `${at} is truncated`);
  if (!padded) assert.equal(span, bytes.length, `${at} has trailing bytes`);
  else assert.ok(bytes.subarray(span).every((byte) => byte === 0), `${at} has non-zero trailing bytes`);
  return value;
}
function encode(idl, name, value) {
  const buffer = Buffer.alloc(65_536), length = layout(idl, name).encode(value, buffer);
  return Buffer.from(buffer.subarray(0, length));
}
const programName = (programId) => Object.entries(archived.programs).find(([, row]) => row.programId === programId)?.[0];
const discriminatorOf = (idl, bytes) => idl.accounts.find((row) => Buffer.from(row.discriminator).equals(bytes.subarray(0, 8)));
const seed = (name) => Buffer.from(active.programs.dusk.idl.constants.find((row) => row.name === name).value.replace(/[[\]\s]/g, '').split(',').map(Number));

/** Re-derive the PDAs a test verifies, so stored bumps match the active program. */
function readdressAccount(name, value) {
  const program = new PublicKey(activeDusk.programId);
  if (name === 'Market') {
    const [address, bump] = PublicKey.findProgramAddressSync([seed('MARKET_V2_SEED_PREFIX'), value.base_side.asset_mint.toBuffer(),
      value.quote_side.asset_mint.toBuffer(), Buffer.from(value.params_hash)], program);
    value.bump = bump;
    value.version = layoutVersion;
    return address.toBase58();
  }
  if (name === 'FutarchyAuthority') {
    const [address, bump] = PublicKey.findProgramAddressSync([seed('FUTARCHY_AUTHORITY_SEED_PREFIX')], program);
    value.bump = bump;
    return address.toBase58();
  }
  return null;
}

function upgradeAccount(account, at) {
  const name = programName(account.owner);
  if (!name) return { account, address: null, name: null };
  const from = archived.programs[name].idl, to = active.programs[name].idl;
  const bytes = Buffer.from(account.data[0], account.data[1]);
  const kind = discriminatorOf(from, bytes);
  assert.ok(kind, `${at} is not a ${name} account`);
  const target = to.accounts.find((row) => row.name === kind.name);
  assert.ok(target, `${at}: ${kind.name} no longer exists in the active ${name} IDL`);
  const previous = decodeExact(from, kind.name, bytes.subarray(8), at, true);
  if (kind.name === 'Market') assert.equal(previous.version, 19, `${at} is not a layout-19 market`);
  const value = upgradeDefined(kind.name, kind.name, previous, `${kind.name}`, { from, to });
  const address = readdressAccount(kind.name, value);
  const data = Buffer.concat([Buffer.from(target.discriminator), encode(to, kind.name, value)]);
  const round = decodeExact(to, kind.name, data.subarray(8), at, false);
  if (kind.name === 'Market') assert.equal(round.version, layoutVersion);
  return { name: kind.name, address,
    account: { ...account, owner: readdress.get(account.owner), data: [data.toString(account.data[1]), account.data[1]], space: data.length } };
}

const pascalToSnake = (text) => text.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
function upgradeReturn(programId, instruction, base64, at) {
  const name = programName(programId);
  assert.ok(name, `${at}: return data from an unknown program`);
  const from = archived.programs[name].idl, to = active.programs[name].idl;
  const before = from.instructions.find((row) => row.name === instruction), after = to.instructions.find((row) => row.name === instruction);
  assert.ok(before?.returns?.defined && after?.returns?.defined, `${at}: ${instruction} has no defined return type in both IDLs`);
  const value = decodeExact(from, before.returns.defined.name, Buffer.from(base64, 'base64'), at, false);
  const upgraded = upgradeDefined(after.returns.defined.name, before.returns.defined.name, value, before.returns.defined.name, { from, to });
  const bytes = encode(to, after.returns.defined.name, upgraded);
  decodeExact(to, after.returns.defined.name, bytes, at, false);
  return bytes.toString('base64');
}

function upgradeFixture(source) {
  const bytes = readFileSync(resolve(fixtures, source)), original = JSON.parse(bytes.toString('utf8'));
  assert.equal(original.protocolRevision, ARCHIVED_REVISION, `${source} is not a ${ARCHIVED_REVISION} fixture`);
  assert.ok(readdress.has(original.programId), `${source} does not name an archived program`);
  const fixture = structuredClone(original);
  const value = fixture.result.value;
  let market = null;
  value.accounts = value.accounts.map((account, index) => {
    if (!account) return account;
    const upgraded = upgradeAccount(account, `${source} account ${index}`);
    if (upgraded.name === 'Market') {
      assert.equal(market, null, `${source} has more than one market`);
      market = upgraded.address;
    }
    return upgraded.account;
  });
  assert.ok(market, `${source} has no market account`);
  // Logs: invoke/return lines name the program; return payloads follow the
  // instruction that the preceding `Instruction:` log names.
  let instruction = null, last = null;
  value.logs = value.logs.map((line, index) => {
    const named = /^Program log: Instruction: (\w+)$/.exec(line);
    if (named) instruction = pascalToSnake(named[1]);
    const returned = /^Program return: (\w+) (\S+)$/.exec(line);
    if (returned) {
      assert.ok(instruction, `${source} log ${index}: return data without an instruction`);
      last = { programId: returned[1], instruction, data: upgradeReturn(returned[1], instruction, returned[2], `${source} log ${index}`) };
      return `Program return: ${readdress.get(returned[1])} ${last.data}`;
    }
    let next = line;
    for (const [from, to] of readdress) next = next.split(from).join(to);
    return next;
  });
  if (value.returnData) {
    const [data, encoding] = value.returnData.data;
    assert.equal(encoding, 'base64');
    assert.ok(last && last.programId === value.returnData.programId, `${source} returnData is not the final logged return`);
    assert.equal(upgradeReturn(value.returnData.programId, last.instruction, data, `${source} returnData`), last.data);
    value.returnData = { ...value.returnData, programId: readdress.get(value.returnData.programId), data: [last.data, 'base64'] };
  }
  for (const [from] of readdress) assert.ok(!JSON.stringify(fixture.result).includes(from), `${source} still names ${from}`);
  return {
    market,
    programId: readdress.get(original.programId),
    protocolRevision: active.lock.revision,
    sdkVersion,
    result: fixture.result,
    provenance: `Synthetic layout-${layoutVersion} re-encode of the historical layout-19 inputs in ${source} (protocol ${ARCHIVED_REVISION}), `
      + `generated offline by api/scripts/upgrade-fixtures-layout25.mjs: same-named fields copied, NAD prices scaled to 1e18, new fields zero, `
      + `program IDs and the market PDA re-addressed to the active pin. The return data is the historical preview output re-encoded, `
      + `not an SBF receipt of the layout-${layoutVersion} binary, and the market is not a live market.`,
    sourceFixture: source,
    sourceFixtureSha256: sha256(bytes),
    sourceCapturedAt: original.sourceCapturedAt,
  };
}

const changed = [];
for (const { source, output } of FIXTURES) {
  const text = JSON.stringify(upgradeFixture(source), null, 2) + '\n', path = resolve(fixtures, output);
  if (check) {
    assert.equal(readFileSync(path, 'utf8'), text, `${output} is stale: rerun api/scripts/upgrade-fixtures-layout25.mjs`);
  } else {
    writeFileSync(path, text);
    changed.push(output);
  }
}
console.log(JSON.stringify({ revision: active.lock.revision, layoutVersion, sdkVersion, written: changed, checked: check ? FIXTURES.map((row) => row.output) : [],
  droppedFields: [...dropped.keys()].sort() }, null, 2));
