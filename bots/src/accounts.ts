import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import type { Account } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";

import { decryptKeystore } from "./keystore.ts";

/** The four demo identities, and their account numbers on a local Anvil chain. */
export const ROLES = { deployer: 0, careful: 1, reckless: 2, keeper: 3 } as const;
export type Role = keyof typeof ROLES;

// Anvil's public test phrase. Its keys are known to everyone, so it is only ever used on chain 31337.
const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";

/**
 * Local chain: Anvil's test accounts. Any other chain: the Foundry keystore `surety-<role>`, with the password
 * typed at the prompt. Set SURETY_KEYSTORE_DIR if the keystores are not in ~/.foundry/keystores (for example when
 * Foundry runs in WSL and the bots run on Windows).
 */
export async function loadAccount(role: Role, chainId: number): Promise<Account> {
  if (chainId === 31337) return mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: ROLES[role] });

  const dir = process.env.SURETY_KEYSTORE_DIR ?? join(homedir(), ".foundry", "keystores");
  const path = join(dir, `surety-${role}`);
  let json: string;
  try {
    json = readFileSync(path, "utf8");
  } catch {
    throw new Error(`No keystore at ${path}. Create it with: cast wallet import surety-${role} --interactive`);
  }
  return privateKeyToAccount(decryptKeystore(json, await askHidden(`Password for surety-${role}: `)));
}

function askHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("A terminal is needed to type the keystore password.");
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const lines = createInterface({ input: process.stdin, output: silent, terminal: true });
  process.stdout.write(prompt);
  return new Promise((resolve) =>
    lines.question("", (answer) => {
      lines.close();
      process.stdout.write("\n");
      resolve(answer);
    }),
  );
}
