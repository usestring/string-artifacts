# Google

Use `AUTH_PROVIDER=oidc`.

## In the Google Cloud console

**APIs & Services → Credentials → Create credentials → OAuth client ID**, application type **Web
application**, with the authorized redirect URI `<APP_ORIGIN>/auth/callback`. Configure the OAuth
consent screen first if asked; an Internal app limits sign-in to your Google Workspace.

## Settings

```
AUTH_PROVIDER=oidc
AUTH_ISSUER=https://accounts.google.com
AUTH_CLIENT_ID=….apps.googleusercontent.com
AUTH_CLIENT_SECRET=…
AUTH_ALLOWED_DOMAINS=example.com
AUTH_ADMIN_RULE=emails:ana@example.com
```

Google takes the secret as HTTP Basic or in the body, so the default `AUTH_TOKEN_AUTH_METHOD` works.

Without an Internal app, `AUTH_ALLOWED_DOMAINS` is what keeps personal Gmail accounts out.
