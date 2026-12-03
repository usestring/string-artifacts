// Clerk as the preset signs in through it: the fake issuer with Clerk's fixed endpoints, no
// discovery, and an organization in userinfo's public_metadata.
import { CLERK } from "./fakes";
import { FakeIssuer, generateSigningKeys } from "./fake_issuer";

export { generateSigningKeys, sessionCookieFrom, type Account } from "./fake_issuer";

export class FakeClerk extends FakeIssuer {
  static async create(): Promise<FakeClerk> {
    return new FakeClerk(
      {
        origin: CLERK,
        discovery: false,
        paths: { authorize: "/oauth/authorize", token: "/oauth/token", userinfo: "/oauth/userinfo", jwks: "/.well-known/jwks.json" },
        algorithm: "RS256",
        clientAuth: "client_secret_post",
        userinfoFor: (account) => ({
          object: "user_info",
          user_id: account.sub,
          public_metadata: {}
        })
      },
      await generateSigningKeys("RS256")
    );
  }
}
