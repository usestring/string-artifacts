import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fetchChecked, type Network } from "./network";
import { SYSTEM_NETWORK, systemNetwork } from "./server";

test("a GET goes on to the next address when one fails; a POST, which the first may have taken, only when its caller says it may repeat; a streamed body never", async () => {
  const tried: string[] = [];
  const network: Network = {
    resolve: async () => [],
    fetch: (url) => Promise.reject(new Error(`sent ${url} by name`)),
    fetchAt: async (url, address) => {
      tried.push(address);
      if (address === "93.184.216.34") throw new TypeError("connection reset");
      return new Response("arrived");
    }
  };
  /** What came of the request, then the addresses it went to. */
  const send = async (init: RequestInit, options?: { repeatable?: boolean }) => {
    tried.length = 0;
    const outcome = await fetchChecked(network, "https://site.example/", ["2606:2800:220:1::248", "93.184.216.34"], init, options).then(
      (response) => response.text(),
      (error: Error) => error.message
    );
    return [outcome, ...tried];
  };
  const both = ["arrived", "93.184.216.34", "2606:2800:220:1::248"];
  const first = ["connection reset", "93.184.216.34"];
  expect(await send({ method: "GET" })).toEqual(both);
  expect(await send({ method: "POST" })).toEqual(first);
  expect(await send({ method: "POST", body: "hi" }, { repeatable: true })).toEqual(both);
  const stream = new ReadableStream({ start: (controller) => (controller.enqueue(new TextEncoder().encode("hi")), controller.close()) });
  expect(await send({ method: "POST", body: stream, duplex: "half" } as RequestInit, { repeatable: true })).toEqual(first);
});

type Certificate = { key: string; cert: string };

/** A self-signed certificate for `name` and its key, in PEM, made with openssl in `dir`. */
function selfSigned(dir: string, name: string): Certificate {
  const key = join(dir, `${name}.key`);
  const cert = join(dir, `${name}.pem`);
  for (const command of [
    ["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key],
    ["openssl", "req", "-x509", "-new", "-key", key, "-out", cert, "-days", "2", "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`]
  ]) {
    const run = Bun.spawnSync(command, { stderr: "pipe" });
    if (!run.success) throw new Error(`${command.slice(0, 2).join(" ")} failed: ${run.stderr.toString()}`);
  }
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

describe("the server's network", () => {
  let dir: string;
  let servers: Bun.TCPSocketListener<{ text: string; served: number }>[] = [];
  let trusted: BunFetchRequestInit;
  let requests = 0;
  let mostOnOneConnection = 0;
  // WHY: .test never resolves, so a request arrives only through the address it was handed.
  const at = (name: string, path = "/") => `https://${name}:${servers[0].port}${path}`;

  /**
   * A bare HTTPS server, so the test sees how many requests each connection carries. It answers each request with
   * the Host header it was sent, and /moved with a redirect.
   */
  const listen = (hostname: string, port: number, certificate: Certificate) =>
    Bun.listen<{ text: string; served: number }>({
      hostname,
      port,
      tls: certificate,
      socket: {
        open(socket) {
          socket.data = { text: "", served: 0 };
        },
        data(socket, chunk) {
          socket.data.text += chunk.toString();
          const end = socket.data.text.indexOf("\r\n\r\n");
          if (end === -1) return;
          const head = socket.data.text.slice(0, end);
          socket.data.text = socket.data.text.slice(end + 4);
          requests++;
          mostOnOneConnection = Math.max(mostOnOneConnection, ++socket.data.served);
          const host = head.match(/^host: (.*)$/im)?.[1] ?? "";
          socket.write(head.startsWith("GET /moved ") ? "HTTP/1.1 302 Found\r\nlocation: /landed\r\ncontent-length: 0\r\n\r\n" : `HTTP/1.1 200 OK\r\ncontent-length: ${host.length}\r\n\r\n${host}`);
        }
      }
    });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pinned-fetch-"));
    const pinned = selfSigned(dir, "pinned.test");
    const other = selfSigned(dir, "other.test");
    trusted = { tls: { ca: [pinned.cert, other.cert] } };
    // WHY: one port on two addresses, so the same URL reaches either server by the address it is sent to: 127.0.0.1
    // holds pinned.test's certificate and ::1 other.test's. Another process may hold the port on ::1, so try again.
    for (let attempt = 0; servers.length === 0 && attempt < 5; attempt++) {
      const first = listen("127.0.0.1", 0, pinned);
      try {
        servers = [first, listen("::1", first.port, other)];
      } catch {
        first.stop(true);
      }
    }
    if (servers.length === 0) throw new Error("no port was free on both 127.0.0.1 and ::1");
  });

  afterAll(() => {
    for (const server of servers) server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("sends a request to the address it was checked to resolve to, and holds that address's certificate to the name", async () => {
    for (const [name, address] of [
      ["pinned.test", "127.0.0.1"],
      ["other.test", "::1"]
    ]) {
      const response = await fetchChecked(SYSTEM_NETWORK, at(name), [address], trusted);
      expect([response.status, await response.text()]).toEqual([200, `${name}:${servers[0].port}`]);
    }
    // The name sent to another address, which holds another name's certificate, even when the caller asks for no check.
    await expect(fetchChecked(SYSTEM_NETWORK, at("pinned.test"), ["::1"], trusted)).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    const unchecked: BunFetchRequestInit = { tls: { ...trusted.tls, rejectUnauthorized: false } };
    await expect(fetchChecked(SYSTEM_NETWORK, at("pinned.test"), ["::1"], unchecked)).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  });

  test("a second name on the same address gets a connection of its own, as every request does, and no redirect is followed", async () => {
    mostOnOneConnection = 0;
    await (await fetchChecked(SYSTEM_NETWORK, at("pinned.test"), ["127.0.0.1"], trusted)).text();
    await expect(fetchChecked(SYSTEM_NETWORK, at("other.test"), ["127.0.0.1"], trusted)).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    await (await fetchChecked(SYSTEM_NETWORK, at("pinned.test"), ["127.0.0.1"], trusted)).text();
    expect(mostOnOneConnection).toBe(1);
    const moved = await fetchChecked(SYSTEM_NETWORK, at("pinned.test", "/moved"), ["127.0.0.1"], { ...trusted, redirect: "follow" });
    expect([moved.status, moved.headers.get("location")]).toEqual([302, "/landed"]);
  });

  test("below Bun 1.4, which held a certificate to the Host header, nothing goes to a checked address", async () => {
    const before = requests;
    await expect(fetchChecked(systemNetwork("1.3.10"), at("pinned.test"), ["127.0.0.1"], trusted)).rejects.toThrow();
    expect(requests).toBe(before);
  });
});
