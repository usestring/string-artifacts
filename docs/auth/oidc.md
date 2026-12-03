# Any OpenID Connect provider

`AUTH_PROVIDER=oidc` works with any provider that publishes
`<issuer>/.well-known/openid-configuration`. The provider pages ([WorkOS](workos.md),
[Auth0](auth0.md), [Okta](okta.md), [Keycloak](keycloak.md), [Google](google.md)) are this page with
their values filled in.

## What the provider needs

- A confidential web client using the authorization code flow, with the redirect URI
  `<APP_ORIGIN>/auth/callback`.
- PKCE with S256 allowed (String Artifacts always sends it) and `nonce` echoed in the ID token.
- ID tokens signed with RS256 or ES256, listed in the discovery document's
  `id_token_signing_alg_values_supported`.
- `email` and `email_verified` (a boolean) in the ID token or userinfo. Microsoft Entra ID sends no
  `email_verified` and AWS Cognito sends a string, so neither works yet.
- Endpoints may carry a query, such as Azure AD B2C's policy parameter; it is kept.

## Settings

```
AUTH_PROVIDER=oidc
AUTH_ISSUER=https://login.example.com
AUTH_CLIENT_ID=…
AUTH_CLIENT_SECRET=…
AUTH_ADMIN_RULE=claim:groups=artifacts-admins
```

Optional: `AUTH_SCOPES` (default `openid email profile`) and `AUTH_TOKEN_AUTH_METHOD`
(`client_secret_basic`, the default, or `client_secret_post`) ([README.md](README.md) has the full list).

## What happens at sign-in

1. `/auth/login` reads the discovery document, then sends the browser to its
   `authorization_endpoint` with the client ID, redirect URI, scopes, state, nonce and S256 challenge.
   State, nonce, verifier and where to return sit in a ten-minute `__Host-` cookie.
2. `/auth/callback` checks the state and, when the provider names itself (`iss`, RFC 9207), the
   issuer; exchanges the code at `token_endpoint`; and verifies the ID token against `jwks_uri`:
   signature, issuer, audience (and `azp` when there are several), expiry, not-before and nonce.
3. With a `userinfo_endpoint`, userinfo is read with the access token and must name the same subject.
4. The verified email and the admin rule decide the session.

The discovery document's `issuer` must match `AUTH_ISSUER`; a trailing slash on either side is
ignored there, and tokens are then checked against the document's exact value. A mismatch, or no
supported signing algorithm, fails the request with the reason in the log.
