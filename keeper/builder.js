// Base Builder Code (ERC-8021): every transaction the app sends ends with an attribution suffix, so Base counts the
// activity as Ticker Kombat's (Base Dashboard, Stocks Maxxing judging). The suffix is
//   <codes as ASCII, comma separated> <1-byte length> <1-byte schema id 00> <16-byte marker 8021…8021>
// and is read backwards from the end of the calldata. Solidity ignores calldata past the arguments, so the
// contract calls (and USDC approve) behave exactly the same with it.
//
// Env: BUILDER_CODE overrides the code (comma separated for several); "off" sends without a suffix.
// The browser gets the same value from /api/wallet/config (web/wallet.js appends it there).
//
// Attribution is auxiliary: it must never stop a checkpoint, refund or seed. If adding the suffix fails before
// the transaction is signed, the transaction goes out without it. Broadcasting happens once either way, so a
// fallback can never send the same transaction twice.
const { Transaction } = require('ethers');

const DEFAULT_CODE = 'bc_td3eycyx';
const MARKER = '80218021802180218021802180218021';

/** The builder codes to attribute to ([] = off). */
function codes(env = process.env) {
  const v = env.BUILDER_CODE;
  const raw = v === undefined || v === null || String(v).trim() === '' ? DEFAULT_CODE : String(v).trim();
  if (/^(off|none|0|false)$/i.test(raw)) return [];
  return raw.split(',').map((s) => s.trim()).filter((s) => /^[\x21-\x7e]+$/.test(s) && !s.includes(','));
}

/** ERC-8021 schema 0 suffix as hex without 0x ('' when off or too long). */
function suffixFor(list) {
  if (!list || !list.length) return '';
  const ascii = list.join(',');
  if (ascii.length > 255) return '';
  return Buffer.from(ascii, 'ascii').toString('hex') + ascii.length.toString(16).padStart(2, '0') + '00' + MARKER;
}

function suffix(env = process.env) { return suffixFor(codes(env)); }

/** Calldata with the suffix on the end. Already-attributed data is left alone. */
function tag(data, sfx = suffix()) {
  if (!sfx) return data;
  const d = data == null || data === '' ? '0x' : String(data);
  if (!/^0x([0-9a-fA-F]{2})*$/.test(d)) throw new Error('bad calldata');
  if (d.toLowerCase().endsWith(MARKER)) return d;
  return d + sfx;
}

/** Makes every transaction this ethers v6 wallet sends (contract calls included) carry the builder code. */
function attribute(wallet, { env = process.env, log = console.log } = {}) {
  const sfx = suffix(env);
  if (!sfx || !wallet || wallet.__tkBuilder) return wallet;
  const plain = wallet.sendTransaction.bind(wallet);
  let warned = false;
  wallet.sendTransaction = async (tx) => {
    let signed;
    try {
      const pop = await wallet.populateTransaction({ ...tx, data: tag(tx && tx.data, sfx) });
      delete pop.from;
      signed = await wallet.signTransaction(Transaction.from(pop));
    } catch (e) {
      if (!warned) { warned = true; log(`[builder] sending without the builder code suffix: ${String((e && (e.shortMessage || e.message)) || e).slice(0, 160)}`); }
      return plain(tx);
    }
    return wallet.provider.broadcastTransaction(signed);
  };
  Object.defineProperty(wallet, '__tkBuilder', { value: sfx });
  return wallet;
}

module.exports = { DEFAULT_CODE, MARKER, codes, suffix, suffixFor, tag, attribute };
