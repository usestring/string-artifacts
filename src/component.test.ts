import { beforeEach, describe, expect, test } from "bun:test";

import { mintKey, recordSignIn } from "./identity";
import { APP, buildEnv, FakeContext } from "./testing/fakes";
import worker from "./worker";

let env: ReturnType<typeof buildEnv>;
let ctx: FakeContext;
const send = (request: Request) => worker.fetch(request, env, ctx);
const NOW = () => new Date().toISOString();

beforeEach(() => {
  env = buildEnv();
  ctx = new FakeContext();
});

type ToolResult = { isError?: boolean; structuredContent?: any; content: { text: string }[] };

async function keyFor(email: string): Promise<string> {
  const user = await recordSignIn(env.STORE, email, email.split("@")[0], "team", NOW());
  return (await mintKey(env.STORE, { principalID: user.id, name: "test", scope: "write", canActAs: false, createdBy: user.id, expiresAt: null }, NOW())).secret;
}

async function callTool(secret: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await send(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    })
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: ToolResult }).result;
}

async function tool(secret: string, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await callTool(secret, name, args);
  if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
  return result.structuredContent;
}

const COUNTER = `import { useState } from "react";
import * as Papa from "papaparse";

type Props = { start?: number };

export default function Counter({ start = 0 }: Props) {
  const [count, setCount] = useState<number>(start);
  const rows = Papa.parse("a,b").data.length;
  return <button className="rounded bg-teal-600 px-3" onClick={() => setCount(count + 1)}>Clicked {count} times, {rows} rows from "the API"</button>;
}
`;

// WHY: base64, since Bun reads a percent-encoded data: module that default-imports another data: module as a string.
const asModule = (code: string) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
/**
 * The compiled script with its modules swapped for stubs, so it runs here: elements come back as plain objects, and
 * papaparse, like its CDN build, has a default export alone.
 */
const withStubs = (script: string) =>
  script
    .replace('from "react/jsx-runtime"', `from "${asModule("export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;")}"`)
    .replace('from "react"', `from "${asModule("export const useState = (value) => [value, () => {}];")}"`)
    .replace('from "papaparse"', `from "${asModule('export default { parse: (text) => ({ data: text.split(",") }) };')}"`);

describe("publishing a React component", () => {
  test("compiles a lone .tsx, which reads a CommonJS library's namespace as its default, into a page that mounts its default export", async () => {
    const ana = await keyFor("ana@string.example");
    const published = await tool(ana, "publish_artifact", { title: "Counter", files: [{ path: "Counter.tsx", content: COUNTER }] });
    const read = await tool(ana, "read_artifact", { artifact_id: published.id });
    expect(read.files.map((file: { path: string }) => file.path).sort()).toEqual(["Counter.js", "index.html"]);
    const script = (await tool(ana, "read_artifact", { artifact_id: published.id, path: "Counter.js" })).file.content as string;
    const module = await import(asModule(withStubs(script)));
    expect(module.default({ start: 2 })).toMatchObject({ type: "button", props: { children: ["Clicked ", 2, " times, ", 2, ' rows from "the API"'] } });
    const page = (await tool(ana, "read_artifact", { artifact_id: published.id, path: "index.html" })).file.content as string;
    expect(page).toContain('import Component from "./Counter.js"');
    expect(page).toContain("https://cdn.jsdelivr.net/npm/react-dom@");
  });

  test("refuses a component that imports anything but React and the allowed libraries, publishing nothing", async () => {
    const ana = await keyFor("ana@string.example");
    const result = await callTool(ana, "publish_artifact", {
      title: "Chart",
      files: [{ path: "Chart.jsx", content: 'import { LineChart } from "recharts";\nimport { motion } from "framer-motion";\nimport { Card } from "@/components/ui/card";\nexport default () => <Card><motion.div><LineChart /></motion.div></Card>;\n' }]
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('imports framer-motion, @/components/ui/card;');
    expect((await tool(ana, "list_artifacts", {})).artifacts).toHaveLength(0);
  });
});
