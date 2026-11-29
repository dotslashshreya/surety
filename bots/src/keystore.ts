// Reads a Foundry keystore (Web3 Secret Storage v3, what `cast wallet import` writes). The key is decrypted in
// memory only: it is never written to disk or printed.
import { createDecipheriv, pbkdf2Sync, scryptSync } from "node:crypto";
import { bytesToHex, concat, keccak256, type Hex } from "viem";

export function decryptKeystore(json: string, password: string): Hex {
  const file = JSON.parse(json);
  const c = file.crypto ?? file.Crypto;
  if (!c || c.cipher !== "aes-128-ctr") throw new Error("Not a supported keystore file.");

  const p = c.kdfparams;
  const salt = Buffer.from(p.salt, "hex");
  let derived: Buffer;
  if (c.kdf === "scrypt") {
    derived = scryptSync(password, salt, p.dklen, { N: p.n, r: p.r, p: p.p, maxmem: 256 * p.n * p.r });
  } else if (c.kdf === "pbkdf2" && p.prf === "hmac-sha256") {
    derived = pbkdf2Sync(password, salt, p.c, p.dklen, "sha256");
  } else {
    throw new Error(`Unsupported key derivation: ${c.kdf}`);
  }

  const ciphertext = Buffer.from(c.ciphertext, "hex");
  const mac = keccak256(concat([derived.subarray(16, 32), ciphertext]));
  if (mac.slice(2) !== String(c.mac).toLowerCase()) throw new Error("Wrong keystore password.");

  const decipher = createDecipheriv("aes-128-ctr", derived.subarray(0, 16), Buffer.from(c.cipherparams.iv, "hex"));
  return bytesToHex(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}
