import { createCipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { concat, keccak256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

import { loadAccount } from "../src/accounts.ts";
import { decryptKeystore } from "../src/keystore.ts";

// Written by `cast wallet new` for a key that was never printed or funded, so the password protects nothing.
const fixture = readFileSync(new URL("./fixtures/throwaway-keystore.json", import.meta.url), "utf8");
const FIXTURE_ADDRESS = "0x0481594fb796d923f008c74c76dcb776a8c992Dd";

describe("decryptKeystore", () => {
  it("opens a keystore written by Foundry", () => {
    expect(privateKeyToAccount(decryptKeystore(fixture, "surety-test")).address).toBe(FIXTURE_ADDRESS);
  });

  it("refuses a wrong password", () => {
    expect(() => decryptKeystore(fixture, "surety-tesT")).toThrow("Wrong keystore password");
  });

  it("refuses a file it doesn't understand", () => {
    expect(() => decryptKeystore("{}", "x")).toThrow("Not a supported keystore");
    const file = JSON.parse(fixture);
    file.crypto.kdf = "argon2";
    expect(() => decryptKeystore(JSON.stringify(file), "surety-test")).toThrow("Unsupported key derivation");
  });

  it("also opens the PBKDF2 form of the format", () => {
    const key = generatePrivateKey();
    const salt = randomBytes(32);
    const iv = randomBytes(16);
    const derived = pbkdf2Sync("pw", salt, 1000, 32, "sha256");
    const cipher = createCipheriv("aes-128-ctr", derived.subarray(0, 16), iv);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(key.slice(2), "hex")), cipher.final()]);
    const json = JSON.stringify({
      version: 3,
      crypto: {
        cipher: "aes-128-ctr",
        cipherparams: { iv: iv.toString("hex") },
        ciphertext: ciphertext.toString("hex"),
        kdf: "pbkdf2",
        kdfparams: { c: 1000, dklen: 32, prf: "hmac-sha256", salt: salt.toString("hex") },
        mac: keccak256(concat([derived.subarray(16, 32), ciphertext])).slice(2),
      },
    });
    expect(decryptKeystore(json, "pw")).toBe(key);
  });
});

describe("loadAccount", () => {
  const original = process.env.SURETY_KEYSTORE_DIR;
  afterEach(() => {
    if (original === undefined) delete process.env.SURETY_KEYSTORE_DIR;
    else process.env.SURETY_KEYSTORE_DIR = original;
  });

  it("uses Anvil's accounts on a local chain, in the order script/local.sh registers them", async () => {
    expect((await loadAccount("deployer", 31337)).address).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect((await loadAccount("careful", 31337)).address).toBe("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    expect((await loadAccount("reckless", 31337)).address).toBe("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC");
    expect((await loadAccount("keeper", 31337)).address).toBe("0x90F79bf6EB2c4f870365E785982E1f101E93b906");
  });

  it("never uses them on another chain: it wants a keystore", async () => {
    process.env.SURETY_KEYSTORE_DIR = "no-such-folder";
    await expect(loadAccount("keeper", 1301)).rejects.toThrow("cast wallet import surety-keeper");
  });
});
