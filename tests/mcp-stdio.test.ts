import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vite-plus/test";

import { allTools } from "../src/mcp/registry.ts";

const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);

test.skipIf(nodeMajor < 22)(
  "stdio MCP 子进程完成握手、列工具、资源与工具发现",
  async () => {
    const script = path.resolve("src/cli-mcp.ts");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    delete env.LCEDA_TOOLSETS;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--experimental-strip-types", script],
      cwd: process.cwd(),
      env,
      stderr: "pipe",
    });
    const stderr: string[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk.toString("utf8").slice(-1024));
      if (stderr.length > 8) stderr.shift();
    });
    const client = new Client({ name: "mcp-stdio-test", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(allTools().length);
      expect(tools.map((tool) => tool.name)).toContain("lceda_info");

      const resources = await client.listResources();
      const skill = resources.resources.find((resource) =>
        resource.uri.startsWith("lceda://skills/"),
      );
      expect(skill).toBeDefined();
      if (skill) {
        const read = await client.readResource({ uri: skill.uri });
        expect(read.contents.length).toBeGreaterThan(0);
      }

      const result = await client.callTool({ name: "lceda_info", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ name: "lceda-connect" });

      const schema = tools.find(({ name }) => name === "cdp_doc_open")?.inputSchema;
      expect(schema?.properties).toHaveProperty("uuid");
      const discover = await client.callTool({
        name: "lceda_discover",
        arguments: { query: "切换文档" },
      });
      expect(discover.isError).toBeFalsy();
      expect(discover.structuredContent).toMatchObject({
        matchedBy: "intent_alias",
        hits: expect.arrayContaining([
          expect.objectContaining({
            toolName: "cdp_doc_open",
            registered: true,
            hostExposure: "unknown",
            inputSchemaRef: { method: "tools/list", toolName: "cdp_doc_open" },
          }),
        ]),
      });
      for (const [name, executionAvailability] of [
        ["eda_run_drc", "disabled"],
        ["eda_route_nets", "preview_only"],
        ["cdp_eval", "restricted"],
      ] as const) {
        const hint = await client.callTool({ name: "lceda_discover", arguments: { query: name } });
        expect(hint.isError, name).toBeFalsy();
        expect(hint.structuredContent).toMatchObject({
          matchedBy: "exact_name",
          hits: [
            { toolName: name, registered: true, hostExposure: "unknown", executionAvailability },
          ],
        });
      }
    } catch (cause) {
      throw new Error(`MCP stdio integration failed: ${stderr.join("")}`, { cause });
    } finally {
      await client.close();
    }
  },
  90_000,
);
