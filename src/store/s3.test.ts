import { describe, expect, test } from "bun:test";

import { fakeS3 } from "../testing/fakes";

const ok = (body = "") => new Response(body, { status: 200 });

describe("S3Blobs", () => {
  test("addresses keys path-style or as a bucket host, under the configured prefix", async () => {
    const pathStyle = fakeS3(() => ok(), { prefix: "install-1/" });
    await pathStyle.blobs.put("artifacts/art_a/up_1/a b+c.html", new TextEncoder().encode("x"), "text/html");
    expect(pathStyle.sent[0].url.href).toBe("https://s3.example.com/bucket/install-1/artifacts/art_a/up_1/a%20b%2Bc.html");
    expect(pathStyle.sent[0].headers.get("content-type")).toBe("text/html");
    expect(pathStyle.sent[0].headers.get("authorization")).toStartWith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/");

    const hosted = fakeS3(() => ok(), { pathStyle: false, endpoint: "https://s3.us-east-1.amazonaws.com" });
    await hosted.blobs.put("index.html", new TextEncoder().encode("x"), "text/html");
    expect(hosted.sent[0].url.href).toBe("https://bucket.s3.us-east-1.amazonaws.com/index.html");
  });

  test("lists one page, strips the prefix and decodes XML, with the last key as the next cursor", async () => {
    const page = `<ListBucketResult><IsTruncated>true</IsTruncated>
      <Contents><Key>install-1/artifacts/a/one&amp;two.html</Key><Size>1</Size></Contents>
      <Contents><Key>install-1/artifacts/a/three.html</Key><Size>1</Size></Contents></ListBucketResult>`;
    const { blobs, sent } = fakeS3(() => ok(page), { prefix: "install-1/" });
    expect(await blobs.list("artifacts/a/", "artifacts/a/zero.html")).toEqual({
      keys: ["artifacts/a/one&two.html", "artifacts/a/three.html"],
      cursor: "artifacts/a/three.html"
    });
    expect(sent[0].url.search).toBe("?marker=install-1%2Fartifacts%2Fa%2Fzero.html&max-keys=1000&prefix=install-1%2Fartifacts%2Fa%2F");
  });

  test("on Supabase Storage, which refuses ~ in a key, keeps a file name's ~ as ! and lists it back as ~", async () => {
    const page = `<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>install-1/artifacts/a/notes!v2.md</Key></Contents></ListBucketResult>`;
    const endpoint = "https://abcdefghijklmnopqrst.storage.supabase.co/storage/v1/s3";
    const { blobs, sent } = fakeS3((request) => ok(request.method === "GET" ? page : ""), { prefix: "install-1/", endpoint });
    await blobs.put("artifacts/a/notes~v2.md", new TextEncoder().encode("x"), "text/markdown");
    expect(sent[0].url.pathname).toBe("/storage/v1/s3/bucket/install-1/artifacts/a/notes%21v2.md");
    expect(await blobs.list("artifacts/a/", "artifacts/a/notes~v1.md")).toEqual({ keys: ["artifacts/a/notes~v2.md"], cursor: "artifacts/a/notes~v2.md" });
    expect(sent[1].url.searchParams.get("marker")).toBe("install-1/artifacts/a/notes!v1.md");
    await blobs.delete(["artifacts/a/notes~v2.md"]);
    expect(sent[2].body).toContain("<Key>install-1/artifacts/a/notes!v2.md</Key>");
  });

  test("creates a missing bucket in its region, and finds one that exists or that another migrate made first", async () => {
    const missing = fakeS3((request) => (request.method === "HEAD" ? new Response(null, { status: 404 }) : ok()), { region: "eu-west-1" });
    expect(await missing.blobs.ensureBucket()).toBe("created");
    expect([missing.sent[1].method, missing.sent[1].body]).toEqual(["PUT", "<CreateBucketConfiguration><LocationConstraint>eu-west-1</LocationConstraint></CreateBucketConfiguration>"]);
    expect(await fakeS3(() => ok()).blobs.ensureBucket()).toBe("exists");
    const raced = fakeS3((request) =>
      request.method === "HEAD" ? new Response(null, { status: 404 }) : new Response("<Error><Code>BucketAlreadyOwnedByYou</Code></Error>", { status: 409 })
    );
    expect(await raced.blobs.ensureBucket()).toBe("exists");
  });

  test("reads part of a file with a Range header", async () => {
    const { blobs, sent } = fakeS3(() => new Response("Hello", { status: 206 }));
    const part = await blobs.get("artifacts/a/index.html", { offset: 4, length: 5 });
    expect(new TextDecoder().decode(await part!.arrayBuffer())).toBe("Hello");
    expect(sent[0].headers.get("range")).toBe("bytes=4-8");
  });

  test("reads a missing key as null", async () => {
    const { blobs } = fakeS3(() => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 }));
    expect(await blobs.get("artifacts/a/missing.html")).toBeNull();
  });

  test("deletes in bulk, and falls back to one request per key, for good, when the store has no bulk delete", async () => {
    const { blobs, sent } = fakeS3((request) =>
      request.method === "POST" ? new Response("<Error><Code>NotImplemented</Code></Error>", { status: 501 }) : new Response(null, { status: 204 })
    );
    await blobs.delete(["a", "b"]);
    const requests = sent.map((request) => `${request.method} ${request.url.pathname}${request.url.search}`);
    expect(requests[0]).toBe("POST /bucket/?delete=");
    expect(requests.slice(1).sort()).toEqual(["DELETE /bucket/a", "DELETE /bucket/b"]);
    expect(sent[0].body).toContain("<Object><Key>a</Key></Object><Object><Key>b</Key></Object>");
    expect(sent[0].headers.get("x-amz-checksum-sha256")).toMatch(/^[A-Za-z0-9+/]{43}=$/);

    await blobs.delete(["c"]);
    expect(sent.slice(3).map((request) => request.method)).toEqual(["DELETE"]);
  });

  test("falls back to single deletes once, keeping bulk delete, when the refusal is not about bulk delete", async () => {
    let refused = false;
    const { blobs, sent } = fakeS3((request) => {
      if (request.method !== "POST") return new Response(null, { status: 204 });
      if (refused) return ok("<DeleteResult></DeleteResult>");
      refused = true;
      return new Response("<Error><Code>RequestTimeout</Code></Error>", { status: 400 });
    });
    await blobs.delete(["a"]);
    await blobs.delete(["b"]);
    expect(sent.map((request) => request.method)).toEqual(["POST", "DELETE", "POST"]);
  });

  test("reports the keys a bulk delete refused", async () => {
    const { blobs } = fakeS3(() => ok("<DeleteResult><Error><Key>a</Key><Code>AccessDenied</Code><Message>no</Message></Error></DeleteResult>"));
    await expect(blobs.delete(["a", "b"])).rejects.toThrow("storage refused to delete 1 of 2 files, first a: AccessDenied");
  });

  test("names the operation and the store's code when a request fails, and never the secret", async () => {
    const { blobs } = fakeS3(() => new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 }));
    const error = await blobs.put("a", new TextEncoder().encode("x"), "text/plain").catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("storage could not store (HTTP 403 SignatureDoesNotMatch)");
    expect((error as Error).message).not.toContain("secret-never-shown");
  });
});
