# GitHub

`AUTH_PROVIDER=github` signs people in with their GitHub account. GitHub is OAuth 2 without OpenID
Connect, so String Artifacts reads the person from `GET /user` and `GET /user/emails` and uses the
account's verified primary email address. An account without one is refused.

## On GitHub

**Settings → Developer settings → OAuth Apps → New OAuth App** (or the same under an organization):

| Setting | Value |
| --- | --- |
| Homepage URL | `<APP_ORIGIN>` |
| Authorization callback URL | `<APP_ORIGIN>/auth/callback` |

Generate a client secret on the app's page.

## Settings

```
AUTH_PROVIDER=github
AUTH_CLIENT_ID=Ov23…
AUTH_CLIENT_SECRET=…
AUTH_ADMIN_RULE=emails:ana@example.com
AUTH_ALLOWED_DOMAINS=example.com
```

The scopes are `read:user user:email`; String Artifacts sends PKCE and state. GitHub reports no
claims, so `AUTH_ISSUER`, `AUTH_TOKEN_AUTH_METHOD` and `claim:` terms are refused with GitHub. Admins come
from `domain:` and `emails:` terms, and `AUTH_ALLOWED_DOMAINS` decides whose addresses may sign in. Only github.com is supported, not GitHub Enterprise Server.
