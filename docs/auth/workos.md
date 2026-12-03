# WorkOS (AuthKit)

WorkOS AuthKit is an OpenID provider for apps registered as **Connect → OAuth applications**: use
`AUTH_PROVIDER=oidc`.

## In the WorkOS Dashboard

1. **Applications → Create application → OAuth application**. Choose **first-party** for your own
   instance (no consent page), third-party otherwise.
2. Redirect URI: `<APP_ORIGIN>/auth/callback`.
3. Under **Credentials**, create a client secret and copy the client ID and secret.
4. Your AuthKit domain is the issuer, shown under **Domains**, such as `https://example.authkit.app`.

## Settings

```
AUTH_PROVIDER=oidc
AUTH_ISSUER=https://example.authkit.app
AUTH_CLIENT_ID=client_…
AUTH_CLIENT_SECRET=…
AUTH_ADMIN_RULE=domain:example.com
```

AuthKit takes the secret as HTTP Basic or in the body, so the default `AUTH_TOKEN_AUTH_METHOD`
works. Its ID token carries `email` and `email_verified` for the `email` scope and `name` for
`profile`.
