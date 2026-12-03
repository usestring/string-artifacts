# Auth0

Use `AUTH_PROVIDER=oidc`.

## In the Auth0 Dashboard

**Applications → Create Application → Regular Web Applications**, then on its Settings tab:

| Setting | Value |
| --- | --- |
| Allowed Callback URLs | `<APP_ORIGIN>/auth/callback` |
| Credentials → Authentication Method | Client Secret (Post), the default, or Client Secret (Basic) |

The **Domain** is your tenant, such as `example.us.auth0.com`; the issuer is
`https://example.us.auth0.com/`.

## Settings

```
AUTH_PROVIDER=oidc
AUTH_ISSUER=https://example.us.auth0.com/
AUTH_CLIENT_ID=…
AUTH_CLIENT_SECRET=…
AUTH_TOKEN_AUTH_METHOD=client_secret_post    # match the application's Authentication Method
```

Auth0 checks the secret with the method the application names, so `AUTH_TOKEN_AUTH_METHOD` must
match it: `client_secret_post` for Client Secret (Post), unset for Client Secret (Basic).

**Admins by role.** Auth0 adds custom claims only from an Action, namespaced by a URL. An Action on
Login that sets `api.idToken.setCustomClaim("https://artifacts.example.com/roles", event.authorization.roles)`
pairs with `AUTH_ADMIN_RULE=claim:https://artifacts.example.com/roles=artifacts-admin`.
