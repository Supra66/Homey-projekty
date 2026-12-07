'use strict';

/*
 * Bangcle white-box AES envelope used by the BYD app.
 *
 * Ported unchanged (apart from formatting) from ioBroker.byd by TA2k
 * (https://github.com/TA2k/ioBroker.byd, MIT licence), which in turn is
 * based on the reverse engineering work in Niek/BYD-re and pyBYD.
 * Output is verified to be byte-identical with pyBYD's implementation.
 */

const encodedAuthTables = require('./bangcle_auth_tables');

function decodeTable(name, expectedLength) {
  const base64 = encodedAuthTables[name];
  if (typeof base64 !== 'string' || !base64.length) {
    throw new Error(`Missing embedded auth table: ${name}`);
  }
  const table = Buffer.from(base64, 'base64');
  if (table.length !== expectedLength) {
    throw new Error(`Embedded auth table ${name} has unexpected size ${table.length} (expected ${expectedLength})`);
  }
  return table;
}

let AUTH_TABLES = null;
function tables() {
  if (!AUTH_TABLES) {
    AUTH_TABLES = Object.freeze({
      invRound: decodeTable('invRound', 0x28000),
      invXor: decodeTable('invXor', 0x3c000),
      invFirst: decodeTable('invFirst', 0x1000),
      round: decodeTable('round', 0x28000),
      xor: decodeTable('xor', 0x3c000),
      final: decodeTable('final', 0x1000),
      permDecrypt: decodeTable('permDecrypt', 8),
      permEncrypt: decodeTable('permEncrypt', 8),
    });
  }
  return AUTH_TABLES;
}

function prepareAESMatrix(input, output) {
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      output[col * 8 + row] = input[col + row * 4];
    }
  }
}

function newScratch() {
  return {
    state32: new Uint8Array(32),
    tmp32: new Uint8Array(32),
    temp64: Buffer.alloc(64),
    out: new Uint8Array(16),
  };
}

function decryptBlockAuth(block, scratch) {
  const t = tables();
  const { state32: state, temp64, tmp32, out: output } = scratch;

  prepareAESMatrix(block, state);

  for (let round = 9; round >= 1; round -= 1) {
    const lVar21 = round * 4;
    let permPtr = 0;

    for (let i = 0; i < 4; i += 1) {
      const bVar3 = t.permDecrypt[permPtr];
      const lVar16 = i * 8;
      const base = i * 16;
      for (let j = 0; j < 4; j += 1) {
        const uVar7 = (bVar3 + j) & 3;
        const byteVal = state[lVar16 + uVar7];
        const idx = byteVal + (i + (lVar21 + uVar7) * 4) * 256;
        temp64.writeUInt32LE(t.invRound.readUInt32LE(idx * 4), base + j * 4);
      }
      permPtr += 2;
    }

    let iVar15 = 1;
    for (let col = 0; col < 4; col += 1) {
      let offset = col;
      for (let row = 0; row < 4; row += 1) {
        const local10 = temp64[offset];
        let uVar6 = local10 & 0xf;
        let uVar26 = local10 & 0xf0;
        const f = [temp64[offset + 0x10], temp64[offset + 0x20], temp64[offset + 0x30]];
        const lVar2 = row * 0x18 + round * 0x60;
        let iVar25 = iVar15;
        for (let k = 0; k < 3; k += 1) {
          const b = f[k];
          const uVar27 = uVar6 | ((b << 4) & 0xff);
          uVar26 = (uVar26 >> 4) | ((b >> 4) << 4);
          uVar6 = t.invXor[(lVar2 + (iVar25 - 1)) * 0x100 + uVar27] & 0xf;
          uVar26 = (t.invXor[(lVar2 + iVar25) * 0x100 + uVar26] & 0xf) << 4;
          iVar25 += 2;
        }
        state[row + col * 8] = (uVar26 | uVar6) & 0xff;
        offset += 4;
      }
      iVar15 += 6;
    }
  }

  tmp32.set(state);
  let uVar8 = 1;
  let uVar10 = 3;
  let uVar12 = 2;
  for (let row = 0; row < 4; row += 1) {
    state[row] = t.invFirst[tmp32[row] + row * 0x400];
    const row1 = uVar10 & 3;
    state[8 + row] = t.invFirst[tmp32[8 + row1] + row1 * 0x400 + 0x100];
    const row2 = uVar12 & 3;
    state[0x10 + row] = t.invFirst[tmp32[0x10 + row2] + row2 * 0x400 + 0x200];
    const row3 = uVar8 & 3;
    state[0x18 + row] = t.invFirst[tmp32[0x18 + row3] + row3 * 0x400 + 0x300];
    uVar8 += 1;
    uVar10 += 1;
    uVar12 += 1;
  }

  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      output[col + row * 4] = state[col * 8 + row];
    }
  }
  return output;
}

function encryptBlockAuth(block, scratch) {
  const t = tables();
  const { state32: state, temp64, tmp32, out: output } = scratch;

  prepareAESMatrix(block, state);

  for (let round = 0; round < 9; round += 1) {
    const lVar21 = round * 4;
    let permPtr = 0;

    for (let i = 0; i < 4; i += 1) {
      const bVar4 = t.permEncrypt[permPtr];
      const lVar16 = i * 8;
      const base = i * 16;
      for (let j = 0; j < 4; j += 1) {
        const uVar8 = (bVar4 + j) & 3;
        const byteVal = state[lVar16 + uVar8];
        const idx = byteVal + (i + (lVar21 + uVar8) * 4) * 256;
        temp64.writeUInt32LE(t.round.readUInt32LE(idx * 4), base + j * 4);
      }
      permPtr += 2;
    }

    let iVar16 = 1;
    for (let col = 0; col < 4; col += 1) {
      let offset = col;
      for (let row = 0; row < 4; row += 1) {
        const local10 = temp64[offset];
        let uVar7 = local10 & 0xf;
        let uVar26 = local10 & 0xf0;
        const f = [temp64[offset + 0x10], temp64[offset + 0x20], temp64[offset + 0x30]];
        const lVar2 = row * 0x18 + round * 0x60;
        let iVar25 = iVar16;
        for (let k = 0; k < 3; k += 1) {
          const b = f[k];
          const uVar27 = uVar7 | ((b << 4) & 0xff);
          uVar26 = (uVar26 >> 4) | ((b >> 4) << 4);
          uVar7 = t.xor[(lVar2 + (iVar25 - 1)) * 0x100 + uVar27] & 0xf;
          uVar26 = (t.xor[(lVar2 + iVar25) * 0x100 + uVar26] & 0xf) << 4;
          iVar25 += 2;
        }
        state[row + col * 8] = (uVar26 | uVar7) & 0xff;
        offset += 4;
      }
      iVar16 += 6;
    }
  }

  tmp32.set(state);
  let uVar13 = 3;
  let uVar9 = 2;
  let uVar11 = 1;
  let uVar8 = 0;
  for (let row = 0; row < 4; row += 1) {
    const row0 = uVar8 & 3;
    state[row] = t.final[tmp32[row0] + row0 * 0x400];
    const row1 = uVar11 & 3;
    state[8 + row] = t.final[tmp32[8 + row1] + row1 * 0x400 + 0x100];
    const row2 = uVar9 & 3;
    state[0x10 + row] = t.final[tmp32[0x10 + row2] + row2 * 0x400 + 0x200];
    const row3 = uVar13 & 3;
    state[0x18 + row] = t.final[tmp32[0x18 + row3] + row3 * 0x400 + 0x300];
    uVar8 += 1;
    uVar11 += 1;
    uVar9 += 1;
    uVar13 += 1;
  }

  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      output[col + row * 4] = state[col * 8 + row];
    }
  }
  return output;
}

function xorInto(target, source) {
  for (let i = 0; i < target.length; i += 1) target[i] ^= source[i];
}

function decryptCbc(data) {
  if (data.length % 16 !== 0) throw new Error('Bangcle ciphertext length must be multiple of 16');
  const scratch = newScratch();
  const result = Buffer.alloc(data.length);
  let prev = new Uint8Array(16);
  for (let offset = 0; offset < data.length; offset += 16) {
    const block = data.subarray(offset, offset + 16);
    const decoded = Buffer.from(decryptBlockAuth(block, scratch));
    xorInto(decoded, prev);
    decoded.copy(result, offset);
    prev = Uint8Array.from(block);
  }
  return result;
}

function encryptCbc(data) {
  if (data.length % 16 !== 0) throw new Error('Bangcle plaintext length must be multiple of 16');
  const scratch = newScratch();
  const result = Buffer.alloc(data.length);
  let prev = new Uint8Array(16);
  for (let offset = 0; offset < data.length; offset += 16) {
    const block = Buffer.from(data.subarray(offset, offset + 16));
    xorInto(block, prev);
    const encrypted = encryptBlockAuth(block, scratch);
    Buffer.from(encrypted).copy(result, offset);
    prev = Uint8Array.from(encrypted);
  }
  return result;
}

function stripPkcs7(buffer) {
  if (buffer.length === 0) return buffer;
  const pad = buffer[buffer.length - 1];
  if (pad === 0 || pad > 16) return buffer;
  for (let i = buffer.length - pad; i < buffer.length; i += 1) {
    if (buffer[i] !== pad) return buffer;
  }
  return buffer.subarray(0, buffer.length - pad);
}

function addPkcs7(buffer) {
  const pad = 16 - (buffer.length % 16);
  return Buffer.concat([buffer, Buffer.alloc(pad, pad)]);
}

function normaliseInput(input) {
  let cleaned = String(input || '').replace(/\s+/g, '').trim();
  cleaned = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned.length) throw new Error('Bangcle input is empty');
  if ((cleaned.startsWith('F') || cleaned.startsWith('S')) && cleaned.length > 1) {
    cleaned = cleaned.slice(1);
  }
  const remainder = cleaned.length % 4;
  if (remainder !== 0) cleaned += '='.repeat(4 - remainder);
  return cleaned;
}

/** Decode a Bangcle envelope ("F" + base64) to a Buffer. */
function decodeEnvelope(text) {
  const ciphertext = Buffer.from(normaliseInput(text), 'base64');
  if (!ciphertext.length) throw new Error('Bangcle ciphertext is empty');
  if (ciphertext.length % 16 !== 0) {
    throw new Error(`Bangcle ciphertext length ${ciphertext.length} is not a multiple of 16`);
  }
  return stripPkcs7(decryptCbc(ciphertext));
}

/** Encode a string/Buffer into a Bangcle envelope ("F" + base64). */
function encodeEnvelope(plaintext) {
  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  return `F${encryptCbc(addPkcs7(plainBuf)).toString('base64')}`;
}

module.exports = { decodeEnvelope, encodeEnvelope };
