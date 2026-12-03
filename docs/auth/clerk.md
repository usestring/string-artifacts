# Clerk

`AUTH_PROVIDER=clerk` signs people in through a Clerk instance with its fixed OAuth endpoints
(`/oauth/authorize`, `/oauth/token`, `/oauth/userinfo`, `/.well-known/jwks.json` under the issuer),
so a sign-in costs no discovery request.

## In the Clerk Dashboard

Under **Configure → OAuth applications → Add OAuth application**:

| Setting | Value |
| --- | --- |
| Name | String Artifacts |
| Scopes | `openid`, `email`, `profile` and `public_metadata`, which the preset asks for |
| Redirect URI | `<APP_ORIGIN>/auth/callback` |
| Public | off: a confidential client, whose secret only the server holds |
| Require PKCE | on: String Artifacts always sends an S256 challenge |
| Consent screen | off for your own app; on only adds an approval step |

Clerk shows the client secret once.

## Settings

```jsonc
"AUTH_PROVIDER": "clerk",
"AUTH_ISSUER": "https://clerk.example.com",   // the instance's Frontend API URL
"AUTH_ADMIN_RULE": "domain:example.com"
```

and the secrets `AUTH_CLIENT_ID` and `AUTH_CLIENT_SECRET`.

The preset asks for `openid email profile public_metadata`. To leave `public_metadata` out of the
application's scopes, set `AUTH_SCOPES=openid email profile`. The secret is sent in the token request body
(`client_secret_post`).

