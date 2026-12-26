import assert from "node:assert";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, it } from "vitest";
import { loadConfig, readPackageVersion } from "../config.js";
import { type ChronicleGuideArgs, handleChronicleGuide } from "../guide.js";
import { createChronicleServer } from "../index.js";

const EXPECTED_VERSION = readPackageVersion();

describe("Dynamic Topic-Based chronicle_guide Test Suite", () => {
  function getGuide(args?: ChronicleGuideArgs): { version: string; content: string } {
    const res = handleChronicleGuide(args);
    assert.ok(res.content && res.content.length > 0);
    return JSON.parse(res.content[0].text);
  }

  it("TC-GUIDE-01: should return v3 general overview, 8 tools, 4 resources, and 4 orthogonal axes on default invocation", () => {
    const resNoArgs = getGuide();
    assert.strictEqual(resNoArgs.version, EXPECTED_VERSION);
    assert.ok(resNoArgs.content.includes("## Topic: General Quickstart & Tool Surface"));
    assert.ok(resNoArgs.content.includes(`### chronicle-mcp (v${EXPECTED_VERSION})`));
    assert.ok(resNoArgs.content.includes("### Four Orthogonal Retrieval Axes"));
    assert.ok(resNoArgs.content.includes("### 8 Tools"));
    assert.ok(resNoArgs.content.includes("### 4 MCP Resources"));
    assert.ok(resNoArgs.content.includes("list_sessions"));
    assert.ok(resNoArgs.content.includes("search_history"));
    assert.ok(resNoArgs.content.includes("query_steps"));
    assert.ok(resNoArgs.content.includes("inspect_session"));
    assert.ok(resNoArgs.content.includes("query_transcript"));
    assert.ok(resNoArgs.content.includes("get_tool_usage_stats"));
    assert.ok(resNoArgs.content.includes("get_session_benchmarks"));
    assert.ok(resNoArgs.content.includes("sync_history"));
    assert.ok(resNoArgs.content.includes("chronicle://guide/{topic}"));
    assert.ok(resNoArgs.content.includes("chronicle://status"));
    assert.ok(resNoArgs.content.includes("chronicle://sessions/{sessionId}/artifacts/{filename}"));
    assert.ok(resNoArgs.content.includes("chronicle://sessions/{sessionId}/inbox"));
    assert.ok(resNoArgs.content.includes("*Topics:"));

    const resEmptyObj = getGuide({});
    assert.ok(resEmptyObj.content.includes("## Topic: General Quickstart & Tool Surface"));
  });

  it("TC-GUIDE-02: should return search, steps, and transcript slicing module when topic is 'search'", () => {
    const res = getGuide({ topic: "search" });
    assert.ok(res.content.includes("## Topic: Search, Steps & Transcript Slicing"));
    assert.ok(res.content.includes("search_history"));
    assert.ok(res.content.includes("query_steps"));
    assert.ok(res.content.includes("query_transcript"));
    assert.ok(res.content.includes("maxFieldChars: 0"));
    assert.ok(res.content.includes("matchText"));
    assert.ok(res.content.includes("startStep"));
    assert.ok(res.content.includes("endStep"));
    assert.ok(!res.content.includes("### Four Orthogonal Retrieval Axes"));
  });

  it("TC-GUIDE-03: should return artifacts module exclusively when topic is 'artifacts'", () => {
    const res = getGuide({ topic: "artifacts" });
    assert.ok(res.content.includes("## Topic: Artifact Discovery & Direct Disk Export"));
    assert.ok(res.content.includes("inspect_session"));
    assert.ok(res.content.includes("headingsOnly"));
    assert.ok(res.content.includes("startLine"));
    assert.ok(res.content.includes("endLine"));
    assert.ok(res.content.includes("All 7 read tools support `output`"));
    assert.ok(!res.content.includes("## Topic: General Quickstart"));
  });

  it("TC-GUIDE-04: should return subagents module exclusively when topic is 'subagents'", () => {
    const res = getGuide({ topic: "subagents" });
    assert.ok(res.content.includes("## Topic: Subagent Swarms & Delivery Inspection"));
    assert.ok(res.content.includes('view: "relationship"'));
    assert.ok(res.content.includes('view: "delivery"'));
    assert.ok(res.content.includes("DELIVERY_UNVERIFIED"));
    assert.ok(res.content.includes("chronicle://sessions/{sessionId}/inbox"));
    assert.ok(!res.content.includes("## Topic: General Quickstart"));
  });

  it("TC-GUIDE-05: should return benchmarks module exclusively when topic is 'benchmarks'", () => {
    const res = getGuide({ topic: "benchmarks" });
    assert.ok(res.content.includes("## Topic: Performance & Token Benchmarking"));
    assert.ok(res.content.includes("chartOutput"));
    assert.ok(res.content.includes("includeChartPayloads"));
    assert.ok(res.content.includes("missingSessionIds"));
    assert.ok(res.content.includes("MIXED_TOKEN_SOURCES"));
    assert.ok(res.content.includes("tokenSource"));
    assert.ok(!res.content.includes("## Topic: General Quickstart"));
  });

  it("TC-GUIDE-06: should return debug_errors module exclusively when topic is 'debug_errors'", () => {
    const res = getGuide({ topic: "debug_errors" });
    assert.ok(res.content.includes("## Topic: Error Diagnosis & Thrashing Detection"));
    assert.ok(res.content.includes("## Thrashing Loops"));
    assert.ok(res.content.includes("query_steps"));
    assert.ok(res.content.includes("thrashThreshold"));
    assert.ok(res.content.includes("sync_history({ force: false })"));
    assert.ok(!res.content.includes("## Topic: General Quickstart"));
  });

  it("TC-GUIDE-07: should concatenate multiple topic modules separated by dividers when topics array is passed", () => {
    const res = getGuide({ topics: ["search", "benchmarks"] });
    assert.ok(res.content.includes("## Topic: Search, Steps & Transcript Slicing"));
    assert.ok(res.content.includes("## Topic: Performance & Token Benchmarking"));
    assert.ok(res.content.includes("\n\n---\n\n"));
    assert.ok(!res.content.includes("## Topic: General Quickstart"));
  });

  it("TC-GUIDE-08: should permissively parse comma-delimited strings in topic or topics", () => {
    const resString = getGuide({ topic: "search,benchmarks" });
    assert.ok(resString.content.includes("## Topic: Search, Steps & Transcript Slicing"));
    assert.ok(resString.content.includes("## Topic: Performance & Token Benchmarking"));

    const resArrayString = getGuide({ topics: ["artifacts, subagents"] });
    assert.ok(resArrayString.content.includes("## Topic: Artifact Discovery & Direct Disk Export"));
    assert.ok(resArrayString.content.includes("## Topic: Subagent Swarms & Delivery Inspection"));
  });

  it("TC-GUIDE-09: should expand topic 'all' into full canonical 6-topic manual with zero drifted aliases or buzzwords", () => {
    const res = getGuide({ topic: "all" });
    assert.strictEqual(res.version, EXPECTED_VERSION);
    assert.ok(res.content.includes("## Topic: General Quickstart & Tool Surface"));
    assert.ok(res.content.includes("## Topic: Search, Steps & Transcript Slicing"));
    assert.ok(res.content.includes("## Topic: Artifact Discovery & Direct Disk Export"));
    assert.ok(res.content.includes("## Topic: Subagent Swarms & Delivery Inspection"));
    assert.ok(res.content.includes("## Topic: Performance & Token Benchmarking"));
    assert.ok(res.content.includes("## Topic: Error Diagnosis & Thrashing Detection"));

    const forbiddenTerms = [
      "zero-copy",
      "RRF k=60",
      "k=60",
      "Vector BLOB RRF",
      "dialogueDetailLevel",
      "executionsDetailLevel",
      "thinkingDetailLevel",
      "systemDetailLevel",
      "linechart_output",
      "linechartOutput",
      "get_session_relationship",
      "get_session_artifacts",
      "2-layer turn & step exploration",
      'format: "compact"',
      "format='compact'",
      "Clamped between 1 and 100",
    ];
    for (const term of forbiddenTerms) {
      assert.strictEqual(res.content.includes(term), false, `Drifted term "${term}" must not appear in v3 guide`);
    }
  });

  it("TC-GUIDE-10: should deduplicate topic requests while preserving caller insertion order", () => {
    const res = getGuide({ topics: ["benchmarks", "search", "benchmarks", "search"] });
    const benchmarksIndex = res.content.indexOf("## Topic: Performance & Token Benchmarking");
    const searchIndex = res.content.indexOf("## Topic: Search, Steps & Transcript Slicing");
    assert.ok(benchmarksIndex !== -1);
    assert.ok(searchIndex !== -1);
    assert.ok(benchmarksIndex < searchIndex);

    assert.strictEqual(res.content.split("## Topic: Performance & Token Benchmarking").length - 1, 1);
    assert.strictEqual(res.content.split("## Topic: Search, Steps & Transcript Slicing").length - 1, 1);
  });

  it("TC-GUIDE-11: should handle case and whitespace insensitivity gracefully", () => {
    const res = getGuide({ topic: "   SEARCH   " });
    assert.ok(res.content.includes("## Topic: Search, Steps & Transcript Slicing"));
    assert.ok(!res.content.includes("Unrecognized topic"));
  });

  it("TC-GUIDE-12: should prune empty tokens without emitting spurious invalid topic warnings", () => {
    const res = getGuide({ topics: ["", "   ", "search,", ",artifacts"] });
    assert.ok(res.content.includes("## Topic: Search, Steps & Transcript Slicing"));
    assert.ok(res.content.includes("## Topic: Artifact Discovery & Direct Disk Export"));
    assert.ok(!res.content.includes("Unrecognized topic"));
  });

  it("TC-GUIDE-13: should fallback to general guide with diagnostic banner when all requested topics are invalid", () => {
    const res = getGuide({ topic: "invalid_topic_xyz" });
    assert.ok(
      res.content.includes(
        '> [!NOTE]\n> Unrecognized topic(s): "invalid_topic_xyz". Defaulting to "general" overview.',
      ),
    );
    assert.ok(res.content.includes("## Topic: General Quickstart & Tool Surface"));
  });

  it("TC-GUIDE-14: should render valid topics and prepend diagnostic banner for partial invalid topics", () => {
    const res = getGuide({ topics: ["search", "non_existent_topic"] });
    assert.ok(
      res.content.includes(
        '> [!NOTE]\n> Unrecognized topic(s): "non_existent_topic". Showing requested valid topic(s): "search".',
      ),
    );
    assert.ok(res.content.includes("## Topic: Search, Steps & Transcript Slicing"));
    assert.ok(!res.content.includes("## Topic: General Quickstart"));
  });

  it("TC-GUIDE-15: should defend against non-string elements at runtime without throwing", () => {
    const res = getGuide({
      topic: 12345 as any,
      topics: [null, undefined, true, {}] as any,
    });
    assert.strictEqual(res.version, EXPECTED_VERSION);
    assert.ok(res.content.includes("## Topic: General Quickstart & Tool Surface"));
  });

  it("TC-GUIDE-16: registers chronicle://guide/{topic} by default and opt-in chronicle_guide tool with --guide-tool matching package version", async () => {
    const [cTransDefault, sTransDefault] = InMemoryTransport.createLinkedPair();
    const defaultServer = createChronicleServer(loadConfig([], {}), { closeStore: () => {} });
    const defaultClient = new Client({ name: "guide-default-client", version: "1.0.0" });
    await defaultServer.connect(sTransDefault);
    await defaultClient.connect(cTransDefault);
    try {
      const { tools } = await defaultClient.listTools();
      assert.strictEqual(
        tools.some((d) => d.name === "chronicle_guide"),
        false,
      );
      const { resourceTemplates } = await defaultClient.listResourceTemplates();
      assert.ok(resourceTemplates.some((t) => t.uriTemplate === "chronicle://guide/{topic}"));
      const readRes = await defaultClient.readResource({ uri: "chronicle://guide/general" });
      assert.ok(readRes.contents.length > 0);
      const first = readRes.contents[0] as { text?: string; mimeType?: string };
      assert.strictEqual(first.mimeType, "text/markdown");
      assert.ok(first.text?.includes(`### chronicle-mcp (v${EXPECTED_VERSION})`));

      const subRes = await defaultClient.readResource({ uri: "chronicle://guide/subagents" });
      const subFirst = subRes.contents[0] as { text?: string; mimeType?: string };
      assert.strictEqual(subFirst.mimeType, "text/markdown");
      assert.ok(subFirst.text?.includes("## Topic: Subagent Swarms & Delivery Inspection"));
    } finally {
      await defaultClient.close();
      await defaultServer.close();
    }

    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const mcpServer = createChronicleServer(loadConfig(["--guide-tool"], {}), { closeStore: () => {} });
    const client = new Client({ name: "guide-test-client", version: "1.0.0" });
    await mcpServer.connect(sTrans);
    await client.connect(cTrans);
    try {
      const { tools } = await client.listTools();
      const guideDef = tools.find((d) => d.name === "chronicle_guide");
      assert.ok(guideDef);
      assert.ok(guideDef.inputSchema.properties?.topic);
      assert.strictEqual(guideDef.inputSchema.properties?.topics, undefined);
      const topicProp = guideDef.inputSchema.properties?.topic as { enum?: string[] } | undefined;
      assert.ok(Array.isArray(topicProp?.enum));
      assert.ok(topicProp?.enum?.includes("search"));

      const res = await client.callTool({ name: "chronicle_guide", arguments: { topic: "subagents" } });
      const first = (res.content as Array<{ text: string }>)[0];
      const parsed = JSON.parse(first.text);
      assert.strictEqual(parsed.version, EXPECTED_VERSION);
      assert.ok(parsed.content.includes("## Topic: Subagent Swarms & Delivery Inspection"));
    } finally {
      await client.close();
      await mcpServer.close();
    }
  });
});
