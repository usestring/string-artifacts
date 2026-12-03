# Supabase Auth

Use `AUTH_PROVIDER=supabase` to sign people in with your own Supabase project: links it emails, the OAuth providers
you turn on in it (Google, GitHub, Keycloak and the rest), its custom OpenID Connect providers, and SAML single
sign-on. The server talks to Supabase Auth's API itself, so no Supabase client runs in the browser, and it works the
same on Cloudflare and on a server. It is one sign-in provider beside the others
([what each gives and costs](../deploy/README.md#choosing-an-engine-and-sign-in)); a server can also use the project
as its engine, for records and files ([docs/deploy/supabase.md](../deploy/supabase.md)).

## In the Supabase dashboard

| Where | What |
| --- | --- |
| **Authentication → URL Configuration → Redirect URLs** | add `<APP_ORIGIN>/auth/callback`, exactly. Supabase sends a sign-in whose return address is not on the list to the Site URL instead, where it never finishes |
| **Project Settings → JWT Keys** | an asymmetric signing key (ECC P-256 or RSA) in use. A project that still signs with its legacy JWT secret creates one there and rotates to it |
| **Authentication → Sign In / Providers → Email** | **Confirm email** on, as it is by default |
| **Authentication → Emails → SMTP Settings** | your own SMTP server, for emailed links: Supabase's built-in one only mails your team's addresses, a few an hour |
| **Authentication → Sign In / Providers** | each OAuth provider you offer, with its client. Register `https://<project ref>.supabase.co/auth/v1/callback` with the provider |
| **Project Settings → API Keys** | copy the publishable key, `sb_publishable_…` |

## Settings

```
AUTH_PROVIDER=supabase
AUTH_ISSUER=https://<project ref>.supabase.co/auth/v1
AUTH_SUPABASE_PUBLISHABLE_KEY=sb_publishable_…
AUTH_SUPABASE_METHODS=google,email
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `AUTH_ISSUER` | required | the project's Auth URL, `https://<project ref>.supabase.co/auth/v1`, which its tokens name as their issuer. Behind a custom domain, use the issuer the tokens name; another one is logged as `the access token was issued by …` |
| `AUTH_SUPABASE_PUBLISHABLE_KEY` | required | the publishable key, or the legacy `anon` key. It is not a secret: every browser that uses the project holds it. A secret or `service_role` key is refused |
| `AUTH_SUPABASE_METHODS` | `email` | the ways to sign in, comma separated, in the order the page shows them |

| Method | Signs in with |
| --- | --- |
| `email` | a link Supabase emails to the address, making the account if there is none |
| `sso` | SAML single sign-on through the identity provider the project has for the address's domain |
| `google`, `github`, `azure`, `keycloak` and the rest | that OAuth provider, by Supabase's name for it |
| `custom:<identifier>` | a custom OAuth or OpenID Connect provider made under **Authentication → Sign In / Providers**, by its identifier |

An OAuth method may take its button's label after `=`, such as `custom:okta=Okta`. `AUTH_CLIENT_ID`,
`AUTH_CLIENT_SECRET`, `AUTH_SCOPES` and `AUTH_TOKEN_AUTH_METHOD` do not apply, since each provider's client is in the
Supabase project, and setting one is an error. `keycloak` asks for the `openid` scope as well, which Keycloak's userinfo
endpoint needs.

## Signing in

With one OAuth method, `/auth/login` goes straight to it. Otherwise it is a page with a button for each OAuth method and
an email field for `email` and `sso`. Every way ends at `/auth/callback` with a code that only the browser that started
holds the key to (PKCE), so:

- an emailed link signs in only in the browser that asked for it, within the hour; opened elsewhere, such as on a phone,
  it shows "Start again";
- an address outside `AUTH_ALLOWED_DOMAINS` is turned away before Supabase emails it or makes an account;
- single sign-on for a domain with no identity provider says so on the page.

## Admins

Claims come from the project's access token, checked against its keys (`/auth/v1/.well-known/jwks.json`): signature,
issuer, expiry, and that it names the user Supabase signed in. The email address, and whether it is confirmed, come from
that user; an unconfirmed one is refused.

`app_metadata` and the claims a Custom Access Token Hook adds are the project's to set. `user_metadata` is not: anyone
signed in can change their own with the publishable key, so `claim:` terms that read it are
refused.

```
AUTH_ADMIN_RULE=claim:app_metadata.artifacts_role=admin
```

Set `app_metadata` from your backend with the service role key, as
`supabase.auth.admin.updateUserById(id, { app_metadata: { artifacts_role: "admin" } })`, or make the account with it before the
person first signs in. A claim a hook adds, such as `user_role`, is read the same way: `claim:user_role=admin`.

## What the project must have

- **Asymmetric signing keys.** A token signed with the legacy JWT secret (HS256) can only be checked with that secret,
  which also mints `service_role` tokens, and asking Supabase for the user instead would lose a hook's claims. So a
  sign-in with one fails, logging the fix.
- **Confirm email on.** With it off, Supabase marks any address an OAuth provider gives it as confirmed, so someone could
  claim an address they do not own through a provider that does not check it. While it is off, no sign-in finishes: an
  OAuth one fails before leaving for the provider, and an emailed link or single sign-on fails when it comes back,
  since the callback cannot tell which way its code was started. Accounts made while it was off stay confirmed.
- **The callback on Redirect URLs**, as above.

A sign-in that cannot work for these reasons, or with a publishable key the project refuses (`/settings answered 401`)
or `sso` offered while the project has SAML off, fails with the cause in the log. A refusal for one person logs
`sign-in refused` with a reason: `Supabase Auth reported …` with Supabase's error code, as for an emailed link that
expired; `Supabase Auth refused the code: …` for a code already redeemed; or `the access token was issued by …` for an
`AUTH_ISSUER` that is not the project's.

## Self-hosted Supabase

`AUTH_ISSUER` is your gateway's `/auth/v1`, such as `https://supabase.example.com/auth/v1`. Supabase's Docker setup
sets its tokens' issuer to `API_EXTERNAL_URL` without that path, so set `GOTRUE_JWT_ISSUER` to the same URL, and give
it asymmetric keys with `utils/add-new-auth-keys.sh` and `GOTRUE_JWT_KEYS`. Supabase Auth takes a custom provider only
over https on a public address.

## Another way

Supabase's OAuth 2.1 server (beta) makes a project an OpenID Connect provider, for `AUTH_PROVIDER=oidc` with the same
issuer, but it needs a sign-in and consent page that you build and host with supabase-js. That has not been tried
here; use it only if you have that page already.
