// How passwords are hashed: argon2id with OWASP's parameters, written as PHC strings, so a hash made on one runtime
// checks on the other. A server uses Bun's own argon2id, which runs off the main thread. A Cloudflare Worker has no
// argon2id, and its PBKDF2 stops at 100,000 iterations where OWASP asks for 600,000, so it runs the reference
// implementation built for WebAssembly (@phi-ag/argon2), which costs about 35 ms of CPU a hash (docs/deploy/cloudflare.md).
import Argon2, { Argon2Type, generateSalt } from "@phi-ag/argon2";
import argon2Module from "@phi-ag/argon2/argon2.wasm";

/** What hashes passwords and checks them: Bun's argon2id on a server, WebAssembly's on a Worker. */
export interface PasswordHasher {
  hash(password: string): Promise<string>;
  /**
   * Whether `password` is the one `stored` was made from. With nothing stored it hashes the password anyway and answers
   * false, taking as long as a real check, so the time a refusal takes says nothing about which addresses have a password.
   */
  verify(password: string, stored: string | null): Promise<boolean>;
}

/** OWASP's Password Storage Cheat Sheet: argon2id with 19 MiB of memory, two passes and one lane. */
export const ARGON2ID = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;
/** Bun.password's salt and hash lengths, which the WebAssembly hasher matches so both write the same strings. */
const SALT_BYTES = 32;
const HASH_BYTES = 32;
const CURRENT = `$argon2id$v=19$m=${ARGON2ID.memoryCost},t=${ARGON2ID.timeCost},p=${ARGON2ID.parallelism}$`;

/** Whether `stored` was made with ARGON2ID; a sign-in rehashes one that was not. */
export const isCurrentHash = (stored: string) => stored.startsWith(CURRENT);

const isArgon2id = (stored: string | null): stored is string => stored?.startsWith("$argon2id$") ?? false;

/** Each hash holds 19 MiB while it runs, so a burst of sign-ins waits its turn rather than using up a small server's memory. */
const AT_ONCE = 4;
let free = AT_ONCE;
const waiting: (() => void)[] = [];

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (free > 0) free--;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await work();
  } finally {
    // WHY: the place passes straight to whoever waits, so no newcomer can take it between the two.
    const next = waiting.shift();
    if (next) next();
    else free++;
  }
}

const BUN_ARGON2ID = { algorithm: "argon2id", memoryCost: ARGON2ID.memoryCost, timeCost: ARGON2ID.timeCost } as const;

export const BUN_PASSWORDS: PasswordHasher = {
  hash: (password) => inTurn(() => Bun.password.hash(password, BUN_ARGON2ID)),

  async verify(password, stored) {
    // WHY: Bun throws on an empty password and on a hash it cannot read, which are wrong answers here, not failures.
    if (isArgon2id(stored)) return inTurn(() => Bun.password.verify(password, stored, "argon2id")).catch(() => false);
    await inTurn(() => Bun.password.hash(password, BUN_ARGON2ID)).catch(() => "");
    return false;
  }
};

let wasm: Promise<Argon2> | undefined;

/** The Worker imports the module compiled; Bun's loader gives its file's path instead, for the tests to compile. */
function wasmArgon2(): Promise<Argon2> {
  wasm ??= (async () => {
    const compiled = typeof argon2Module === "string" ? await WebAssembly.compile(await Bun.file(argon2Module).arrayBuffer()) : argon2Module;
    return new Argon2(await WebAssembly.instantiate(compiled));
  })();
  return wasm;
}

const WASM_ARGON2ID = { ...ARGON2ID, hashLength: HASH_BYTES, type: Argon2Type.Argon2id };

export const WASM_PASSWORDS: PasswordHasher = {
  async hash(password) {
    return (await wasmArgon2()).hash(password, { ...WASM_ARGON2ID, salt: generateSalt(SALT_BYTES) }).encoded;
  },

  async verify(password, stored) {
    const argon2 = await wasmArgon2();
    if (isArgon2id(stored)) return argon2.tryVerify(stored, password, Argon2Type.Argon2id).success;
    argon2.hash(password, { ...WASM_ARGON2ID, salt: generateSalt(SALT_BYTES) });
    return false;
  }
};
