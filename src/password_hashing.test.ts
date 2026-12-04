import { describe, expect, test } from "bun:test";

import { BUN_PASSWORDS, isCurrentHash, WASM_PASSWORDS } from "./password_hashing";

const PASSWORD = "seven lanterns over the harbor";
// Two bytes, three bytes and four bytes a character in UTF-8, so both runtimes must encode it the same way.
const UNICODE = "pässwörd ünïcode 密码 🔑 at the dock";
const PHC = /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{43}\$[A-Za-z0-9+/]{43}$/;

const HASHERS = { "Bun's argon2id": BUN_PASSWORDS, "the Worker's WebAssembly argon2id": WASM_PASSWORDS };

describe("password hashing", () => {
  for (const [name, hasher] of Object.entries(HASHERS)) {
    test(`${name} writes OWASP's argon2id as a PHC string, with a new salt each time`, async () => {
      const [first, second] = [await hasher.hash(PASSWORD), await hasher.hash(PASSWORD)];
      expect(first).toMatch(PHC);
      expect(second).not.toBe(first);
      expect(isCurrentHash(first)).toBe(true);
    });

    test(`${name} answers false, and never throws, for a wrong, empty or unhashed password`, async () => {
      const stored = await hasher.hash(PASSWORD);
      expect(await hasher.verify(PASSWORD, stored)).toBe(true);
      expect(await hasher.verify(`${PASSWORD} `, stored)).toBe(false);
      expect(await hasher.verify("", stored)).toBe(false);
      expect(await hasher.verify(PASSWORD, null)).toBe(false);
      expect(await hasher.verify("", null)).toBe(false);
      expect(await hasher.verify(PASSWORD, "$argon2id$v=19$m=19456,t=2,p=1$not-a-hash")).toBe(false);
      expect(await hasher.verify(PASSWORD, "$2b$10$abcdefghijklmnopqrstuv")).toBe(false);
    });
  }

  test("a hash made on either runtime checks on the other, so an instance can move between a server and a Worker", async () => {
    for (const password of [PASSWORD, UNICODE]) {
      const fromBun = await BUN_PASSWORDS.hash(password);
      const fromWorker = await WASM_PASSWORDS.hash(password);
      expect(await WASM_PASSWORDS.verify(password, fromBun)).toBe(true);
      expect(await BUN_PASSWORDS.verify(password, fromWorker)).toBe(true);
      expect(await WASM_PASSWORDS.verify(`${password}!`, fromBun)).toBe(false);
      expect(await BUN_PASSWORDS.verify(`${password}!`, fromWorker)).toBe(false);
    }
  });

  test("a hash with other parameters still checks, and is not current, so the next sign-in rehashes it", async () => {
    const older = await Bun.password.hash(PASSWORD, { algorithm: "argon2id", memoryCost: 65_536, timeCost: 3 });
    expect(isCurrentHash(older)).toBe(false);
    expect(await WASM_PASSWORDS.verify(PASSWORD, older)).toBe(true);
    expect(await BUN_PASSWORDS.verify(PASSWORD, older)).toBe(true);
  });
});
