import { describe, expect, test } from "bun:test";

import { canonicalQuery, sign, uriEncode } from "./sigv4";

// The worked examples in AWS's "Signature Calculations for the Authorization Header" for S3.
const CREDENTIALS = { accessKeyID: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const AT = new Date("2013-05-24T00:00:00Z");
const signature = (headers: Record<string, string>) => headers.authorization.match(/Signature=(\w+)$/)?.[1];

describe("Signature Version 4", () => {
  test("signs AWS's GET object example", async () => {
    const headers = await sign({ method: "GET", url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"), headers: { Range: "bytes=0-9" } }, CREDENTIALS, "us-east-1", AT);
    expect(headers.authorization).toContain("Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,");
    expect(signature(headers)).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  test("signs AWS's PUT object example, payload included", async () => {
    const headers = await sign(
      {
        method: "PUT",
        url: new URL(`https://examplebucket.s3.amazonaws.com/${uriEncode("test$file.text", true)}`),
        headers: { Date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
        body: new TextEncoder().encode("Welcome to Amazon S3.")
      },
      CREDENTIALS,
      "us-east-1",
      AT
    );
    expect(headers["x-amz-content-sha256"]).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    expect(signature(headers)).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  });

  test("signs AWS's bucket examples, whose query strings are signed sorted and encoded", async () => {
    const lifecycle = new URL("https://examplebucket.s3.amazonaws.com/");
    lifecycle.search = canonicalQuery({ lifecycle: "" });
    expect(signature(await sign({ method: "GET", url: lifecycle }, CREDENTIALS, "us-east-1", AT))).toBe(
      "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543"
    );
    const listing = new URL("https://examplebucket.s3.amazonaws.com/");
    listing.search = canonicalQuery({ prefix: "J", "max-keys": "2" });
    expect(listing.search).toBe("?max-keys=2&prefix=J");
    expect(signature(await sign({ method: "GET", url: listing }, CREDENTIALS, "us-east-1", AT))).toBe(
      "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"
    );
  });

  test("signs a session token from temporary credentials", async () => {
    const headers = await sign({ method: "GET", url: new URL("https://examplebucket.s3.amazonaws.com/test.txt") }, { ...CREDENTIALS, sessionToken: "token" }, "us-east-1", AT);
    expect(headers["x-amz-security-token"]).toBe("token");
    expect(headers.authorization).toContain("SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,");
  });

  test("sorts a query by name, then value, even where one name begins another", () => {
    expect(canonicalQuery({ "max-keys-x": "1", "max-keys": "2", a: "b" })).toBe("a=b&max-keys=2&max-keys-x=1");
  });

  test("encodes everything but unreserved characters, keeping a path's slashes", () => {
    expect(uriEncode("a b+c@d~e/f.html")).toBe("a%20b%2Bc%40d~e%2Ff.html");
    expect(uriEncode("a b+c@d~e/f.html", true)).toBe("a%20b%2Bc%40d~e/f.html");
    expect(uriEncode("é")).toBe("%C3%A9");
  });
});
