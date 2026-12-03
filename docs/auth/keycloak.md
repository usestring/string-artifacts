# Keycloak

Use `AUTH_PROVIDER=oidc`. The issuer is the realm: `https://keycloak.example.com/realms/<realm>`.

## In the Keycloak admin console

**Clients → Create client**:

| Setting | Value |
| --- | --- |
| Client type | OpenID Connect |
| Client authentication | On (a confidential client) |
| Authentication flow | Standard flow only |
| Valid redirect URIs | `<APP_ORIGIN>/auth/callback` |
| Advanced → Proof Key for Code Exchange Code Challenge Method | S256 |

Copy the secret from the client's **Credentials** tab. People need a verified email (the user's
**Email verified** switch, or the realm's "Verify email" login setting).

## Settings

```
AUTH_PROVIDER=oidc
AUTH_ISSUER=https://keycloak.example.com/realms/artifacts
AUTH_CLIENT_ID=string-artifacts
AUTH_CLIENT_SECRET=…
```

Keycloak takes the secret as HTTP Basic or in the body, so the default `AUTH_TOKEN_AUTH_METHOD`
works. It signs with RS256 unless the client's **ID token signature algorithm** is set; ES256 works
too once the realm has an ECDSA key.

**Admins by group.** In the client's dedicated scope (**Client scopes → string-artifacts-dedicated**),
add a **Group Membership** mapper with token claim name `groups`, **Full group path** off and **Add
to ID token** on:

```
AUTH_ADMIN_RULE=claim:groups=artifacts-admins
```

