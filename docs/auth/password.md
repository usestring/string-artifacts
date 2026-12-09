# Password sign-in

People sign in with their email address and a password, which the server checks against a hash in its own
database. It needs no login provider, no OAuth app and no email service, so it is the default: an instance with
`AUTH_PROVIDER` unset uses it, and so does `AUTH_PROVIDER=password`.

There is no sign-up page. The first admin gets a password from the command line, and admins give everyone else
password sign-in on `/admin`. `AUTH_ADMIN_RULE`, `AUTH_BOOTSTRAP_ADMINS`, `AUTH_ALLOWED_DOMAINS` and the session
lengths work as with any provider ([Settings](README.md#settings)); an admin rule's `claim:` terms do not, since a
password carries no claims.

## The first admin

Name them in `AUTH_BOOTSTRAP_ADMINS`, start the server, then set their password where it runs:

```bash
docker exec string-artifacts bun src/cli.ts set-password --email you@example.com
```

It prints a new password once, four groups of four letters and digits. To choose one instead, pipe it in:

```bash
printf '%s' 'four unrelated words, or more' | docker exec -i string-artifacts bun src/cli.ts set-password --email you@example.com
```

Open the app and sign in with that address and password. You can change it on **Settings**.

`set-password` makes the person's account if they have none, replaces any password or set-password link they
had, and ends their sessions. It works for anyone, so it is also how an operator lets a locked-out admin back in.
On Cloudflare, where nothing connects to D1 from the command line, `--sql` prints the SQL that does the same, for
`wrangler d1 execute` ([The first admin](../deploy/cloudflare.md#the-first-admin)).

## Adding people

An admin the admin rule names manages password sign-in on `/admin`, under **Password sign-in**:

- **Add person** takes an email address and shows a set-password link, once. Send it to the person another way,
  in chat or by email: whoever opens it chooses the password and is signed in. A link works once, for 3 days,
  and the list shows whether the person has chosen their password yet.
- **Reset** ends the person's password and sessions and shows a new link.
- **Remove** takes password sign-in away and ends their sessions. Their pages and keys stay until an admin disables
  them under **Members**.

An admin changes their own password on **Settings**, never here. Since a link signs in whoever holds it, send it
to its person only, and reset again if it went astray.

## Changing your password

**Settings**, under **Password**, takes the current password and the new one twice. Your other sessions end; the
one you are in stays. Forgot it? An admin resets it, which gives you a new link.

## Password rules

The rules follow NIST SP 800-63B-4 for a password that is the only factor:

- at least 15 characters, and at most 256, counted as Unicode code points after NFC normalization, so the same
  password typed on another keyboard or system matches;
- no rules about kinds of characters, and spaces are fine;
- refused, compared whole and ignoring case, spaces and punctuation: the email address or the part before its @,
  "String Artifacts", something shorter repeated, and a run along the alphabet, the digits or a keyboard row;
- no expiry.

## How passwords are kept

Passwords are hashed with argon2id at OWASP's parameters: 19 MiB of memory, two passes and one lane, with a
32-byte salt and hash, written as a PHC string such as `$argon2id$v=19$m=19456,t=2,p=1$…`. A server hashes with
Bun's own argon2id. The Cloudflare Worker, which has none, uses the reference implementation compiled to
WebAssembly ([@phi-ag/argon2](https://github.com/phi-ag/argon2)). Both write the same strings and check each
other's, which is what lets `set-password --sql` hash with Bun for a Worker's database. A hash made with other
parameters is replaced at its holder's next sign-in.

A set-password link is kept only as its SHA-256 digest, and a password is never logged. An export leaves
passwords behind ([Moving the team](../deploy/README.md#moving-the-team)).

## Limits

- `PASSWORD_ATTEMPTS_PER_MINUTE` (10): tries a minute at one email address, from anywhere. Changing your password
  counts too.
- `SIGN_INS_PER_MINUTE` (30): sign-in posts a minute from one network, whatever the address.
- A wrong password and an address with no password get the same answer, after the same work, so the sign-in page
  says nothing about who has an account.

Each try costs a hash, about 40 ms of a server's CPU, and on Cloudflare about 35 ms of CPU time, past the Free
plan's 10 ms a request ([Password sign-in and the CPU limit](../deploy/cloudflare.md#password-sign-in-and-the-cpu-limit)).

## Switching providers

Sign-in is a setting, so you can move between password sign-in and a login provider at any time. People keep their
accounts, pages and keys either way, since they are matched by email address. Passwords stay in the database while
another provider is set, and work again when password sign-in comes back.

## Not included

Sign-up, resets by email and email verification are not part of password sign-in: an admin vouches for each
address by adding it. Nor is locking an account after many wrong passwords; the limits above slow guessing
instead. For any of these, use a login provider ([Sign-in](README.md)).
