# Sign-in for String Artifacts

People sign in with a password, the default, or through a login provider chosen by configuration: no code
changes. API keys and service accounts work the same whichever is used; this page is only about people in a
browser.

| `AUTH_PROVIDER` | For | Page |
| --- | --- | --- |
| unset, or `password` | email addresses and passwords kept in the instance's own database, which admins give people; no provider, OAuth app or email service | [password.md](password.md) |
| `clerk` | Clerk, with its fixed endpoints | [clerk.md](clerk.md) |
| `oidc` | any OpenID Connect provider with discovery | [oidc.md](oidc.md), then [WorkOS](workos.md), [Auth0](auth0.md), [Okta](okta.md), [Keycloak](keycloak.md), [Google](google.md) |
| `github` | GitHub accounts (OAuth 2, not OpenID Connect) | [github.md](github.md) |
| `supabase` | your own Supabase project: links it emails, its OAuth and custom OpenID Connect providers, SAML single sign-on | [supabase.md](supabase.md) |

Every login provider redirects back to one URL, which you register with it (with Supabase, on the project's Redirect
URLs); password sign-in has nothing to register:

```
<APP_ORIGIN>/auth/callback        e.g. https://artifacts.example.com/auth/callback
```

## Settings

Set them as Worker vars in `wrangler.jsonc` (secrets with `wrangler secret put`), or as environment
variables for a self-hosted server. A setting that is wrong or does not apply to the chosen
provider fails every request with an error naming it, rather than being ignored.

| Setting | Default | Meaning |
| --- | --- | --- |
| `AUTH_PROVIDER` | `password` | `password`, `clerk`, `oidc`, `github` or `supabase` |
| `AUTH_ISSUER` | required for `clerk`, `oidc` and `supabase` | the provider's issuer URL; for Supabase, the project's Auth URL `https://<project ref>.supabase.co/auth/v1`. https, or http on `localhost` for a provider you run locally. Not used by `github` |
| `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET` | required to sign in, except with `password` and `supabase` | the OAuth client's credentials; keep the secret a secret (`wrangler secret put AUTH_CLIENT_SECRET`). A Supabase project holds its providers' clients, so `supabase` refuses them, with `AUTH_SCOPES` and `AUTH_TOKEN_AUTH_METHOD` |
| `AUTH_SUPABASE_PUBLISHABLE_KEY`, `AUTH_SUPABASE_METHODS` | required; `email` | with `supabase`, the project's publishable key and the ways to sign in ([supabase.md](supabase.md)) |
| `AUTH_SCOPES` | `openid email profile`; Clerk adds `public_metadata`; GitHub `read:user user:email` | what to ask the provider for, space separated |
| `AUTH_TOKEN_AUTH_METHOD` | `client_secret_basic`; Clerk `client_secret_post` | how the client secret reaches the token endpoint: HTTP Basic or the request body. Use the method the provider registered the client with |
| `AUTH_ADMIN_RULE` | nobody | who the instance's admins are; see below |
| `PASSWORD_ATTEMPTS_PER_MINUTE` | 10 | with password sign-in, tries a minute at one email address ([Limits](password.md#limits)) |
| `AUTH_BOOTSTRAP_ADMINS` | none | email addresses that are admins, for a new instance before anything else names one |
| `AUTH_OWNERS` | none | email addresses of the owners: each who is an admin of the team may also share any page of it, as an override the audit log marks ([Owners](../sharing.md#owners)) |
| `AUTH_ALLOWED_DOMAINS` | any | email domains that may sign in, such as `example.com`; anyone else is turned away before an account is made |
| `AUTH_STAFF_SESSION_DAYS` | 30 | session length for an admin an email term names |
| `AUTH_SESSION_DAYS` | 1 | session length for everyone else |
| `MEMBERS_PUBLISH` | `true` | whether people who are not admins publish and create API keys |

Claims are read from the ID token, and from userinfo for anything the token leaves out (Supabase: its
access token, never `user_metadata`). A claim
whose name contains dots, such as an Auth0 namespaced claim `https://artifacts.example.com/roles`,
is matched whole before the path is split.

The email address must be verified. With password sign-in it is, since an admin gave the address its password.
A provider has to send `email_verified: true`, as a boolean,
with it (GitHub: the account's verified primary address; Supabase: a confirmed address). Providers that leave it out, such as
Microsoft Entra ID, or send it as a string, such as AWS Cognito, cannot sign anyone in yet.

## Admins

`AUTH_ADMIN_RULE` is one or more terms separated by spaces. Each takes a comma list, and anyone any
term names is an admin:

| Term | Names |
| --- | --- |
| `domain:example.com` | verified addresses at that domain (not its subdomains) |
| `emails:ana@example.com,ben@example.com` | those addresses |
| `claim:groups=artifacts-admins` | sign-ins whose claim holds that value, alone or in a list. Terms are split on spaces, so a value cannot contain one: name a group such as "Artifacts Admins" by an id or a mapped name without spaces |

Admins manage service accounts, every API key and who may sign in on `/admin`, with password sign-in who has a
password, and see how each version was made. Admin powers work only in a browser session, never through an API key.

- **Email terms** (`domain:`, `emails:`, `AUTH_BOOTSTRAP_ADMINS`) are checked on every request, so
  removing someone takes effect at once, and their sessions last `AUTH_STAFF_SESSION_DAYS`.
- **`claim:`** can only be checked at sign-in, because claims are not stored. The admin status it
  gives lives in that browser session, which lasts `AUTH_SESSION_DAYS`, and ends at once if the
  rule's `claim:` terms change. Removing someone from the provider's group takes effect at their next
  sign-in. Their API keys act as a member, so with `MEMBERS_PUBLISH=false` they are not offered keys
  and do not publish. The admin page lists other claim-made admins as members. Team
  membership with roles, a later change, will store it.
- `AUTH_BOOTSTRAP_ADMINS` are admins for as long as they are listed. Name your first admin here, then
  move to a rule.

## Checking a setup

1. Register the redirect URI with the provider, set the settings, deploy. With password sign-in, set the first
   admin's password instead ([The first admin](password.md#the-first-admin)).
2. Open the app signed out: it sends you to the provider and back to the gallery, or with password sign-in shows
   the sign-in form.
3. An admin sees **Admin** in the header; `/admin` lists the rule as "Admins are …".

A refused sign-in shows a page with the reason and a **Try again** link. The Worker logs the
detail as `sign-in refused` with a reason: a provider that refuses the code (often the wrong
`AUTH_TOKEN_AUTH_METHOD` or redirect URI), a token from another issuer or client, or an unverified
signature. A discovery document for another issuer, or one that signs only with algorithms other
than RS256 and ES256, fails the request with the cause in the log.
