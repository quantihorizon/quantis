const crypto = require('crypto');

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_INDEX = new Map(
  Array.from(BASE58_ALPHABET, (character, index) => [character, index])
);
const BECH32_ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32M_CONST = 0x2bc830a3;

function decodeBase58(address) {
  let value = 0n;
  for (const character of address) {
    const digit = BASE58_INDEX.get(character);
    if (digit === undefined) {
      return null;
    }
    value = value * 58n + BigInt(digit);
  }

  const hex = value.toString(16);
  const body = value === 0n ? Buffer.alloc(0) : Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  const leadingZeroes = (address.match(/^1*/) || [''])[0].length;
  return Buffer.concat([Buffer.alloc(leadingZeroes), body]);
}

function isBase58CheckAddress(address, allowedPrefixes) {
  const decoded = decodeBase58(address);
  if (!decoded || decoded.length !== 25) {
    return false;
  }

  const payload = decoded.subarray(0, 21);
  const checksum = decoded.subarray(21);
  const expectedChecksum = crypto
    .createHash('sha256')
    .update(crypto.createHash('sha256').update(payload).digest())
    .digest()
    .subarray(0, 4);

  return allowedPrefixes.includes(decoded[0]) && checksum.equals(expectedChecksum);
}

function bech32Polymod(values) {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let index = 0; index < BECH32_GENERATORS.length; index += 1) {
      if ((top >>> index) & 1) {
        checksum ^= BECH32_GENERATORS[index];
      }
    }
  }
  return checksum >>> 0;
}

function expandBech32Hrp(hrp) {
  const high = [];
  const low = [];
  for (const character of hrp) {
    const code = character.charCodeAt(0);
    high.push(code >>> 5);
    low.push(code & 31);
  }
  return [...high, 0, ...low];
}

function convertBits(values, fromBits, toBits, pad) {
  let accumulator = 0;
  let bitCount = 0;
  const result = [];
  const maxValue = (1 << toBits) - 1;
  const maxAccumulator = (1 << (fromBits + toBits - 1)) - 1;

  for (const value of values) {
    if (value < 0 || (value >> fromBits) !== 0) {
      return null;
    }
    accumulator = ((accumulator << fromBits) | value) & maxAccumulator;
    bitCount += fromBits;
    while (bitCount >= toBits) {
      bitCount -= toBits;
      result.push((accumulator >> bitCount) & maxValue);
    }
  }

  if (pad) {
    if (bitCount > 0) {
      result.push((accumulator << (toBits - bitCount)) & maxValue);
    }
  } else if (bitCount >= fromBits || ((accumulator << (toBits - bitCount)) & maxValue) !== 0) {
    return null;
  }

  return result;
}

function isBitcoinBech32Address(address) {
  if (
    address.length < 14 ||
    address.length > 90 ||
    (address !== address.toLowerCase() && address !== address.toUpperCase())
  ) {
    return false;
  }

  const normalized = address.toLowerCase();
  const separator = normalized.lastIndexOf('1');
  if (separator < 1 || separator + 7 > normalized.length || normalized.slice(0, separator) !== 'bc') {
    return false;
  }

  const values = [];
  for (const character of normalized.slice(separator + 1)) {
    const value = BECH32_ALPHABET.indexOf(character);
    if (value < 0) {
      return false;
    }
    values.push(value);
  }

  const witnessVersion = values[0];
  if (witnessVersion > 16) {
    return false;
  }

  const checksum = bech32Polymod([...expandBech32Hrp('bc'), ...values]);
  if ((witnessVersion === 0 && checksum !== 1) || (witnessVersion > 0 && checksum !== BECH32M_CONST)) {
    return false;
  }

  const witnessProgram = convertBits(values.slice(1, -6), 5, 8, false);
  if (!witnessProgram || witnessProgram.length < 2 || witnessProgram.length > 40) {
    return false;
  }
  return witnessVersion !== 0 || witnessProgram.length === 20 || witnessProgram.length === 32;
}

function isValidWithdrawalWallet(method, address) {
  if (typeof address !== 'string' || address.length === 0 || address.length > 200) {
    return false;
  }

  if (method === 'Bitcoin (BTC)') {
    return isBitcoinBech32Address(address) || isBase58CheckAddress(address, [0x00, 0x05]);
  }
  if (method === 'Ethereum (ETH)') {
    return /^0x[a-f\d]{40}$/i.test(address);
  }
  if (method === 'USDT (TRC20)') {
    return isBase58CheckAddress(address, [0x41]);
  }
  return false;
}

module.exports = { isValidWithdrawalWallet };
