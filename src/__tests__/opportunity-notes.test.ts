import { describe, it, expect, vi, afterEach } from "vitest";
import worker from "../worker.js";

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "X-CW-Company-Id": "example",
  "X-CW-Public-Key": "pub",
  "X-CW-Private-Key": "priv",
  "X-CW-Client-Id": "client-guid",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type ToolResult = {
  result?: { isError?: boolean; content?: Array<{ text?: string }> };
  error?: unknown;
};

async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await worker.fetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    { AUTH_MODE: "gateway" },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as ToolResult;
}

afterEach(() => vi.unstubAllGlobals());

describe("cw_create_opportunity_note", () => {
  const created = {
    id: 901,
    opportunityId: 42,
    text: "Called the customer",
    type: { id: 3, name: "Call", _info: { noteTypeHref: "x" } },
    flagged: true,
    enteredBy: "jdoe",
    mobileGuid: "ignored",
    _info: { lastUpdated: "2026-12-14T17:00:00Z", updatedBy: "jdoe", dateEntered: "x" },
  };

  it("POSTs text, type and flagged and returns the created note", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(created, 201));
    vi.stubGlobal("fetch", fetchMock);

    const body = await callTool("cw_create_opportunity_note", {
      opportunityId: 42,
      text: "Called the customer",
      typeId: 3,
      flagged: true,
    });

    expect(body.result?.isError).not.toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname.endsWith("/sales/opportunities/42/notes")).toBe(true);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      text: "Called the customer",
      type: { id: 3 },
      flagged: true,
    });
    expect(JSON.parse(body.result?.content?.[0]?.text ?? "")).toEqual({
      id: 901,
      opportunityId: 42,
      type: { id: 3, name: "Call" },
      text: "Called the customer",
      flagged: true,
      enteredBy: "jdoe",
      _info: { lastUpdated: "2026-12-14T17:00:00Z", updatedBy: "jdoe" },
    });
  });

  it("omits flagged when the caller does not set it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(created, 201));
    vi.stubGlobal("fetch", fetchMock);

    await callTool("cw_create_opportunity_note", { opportunityId: 42, text: "Hi", typeId: 3 });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ text: "Hi", type: { id: 3 } });
  });

  it("rejects a missing typeId without calling Manage", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const body = await callTool("cw_create_opportunity_note", { opportunityId: 42, text: "Hi" });

    expect(body.result?.isError === true || body.error !== undefined).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("cw_list_note_types", () => {
  it("GETs /company/noteTypes and returns id and name", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse([
        { id: 3, name: "Call", _info: {} },
        { id: 5, name: "Meeting", defaultFlag: true },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const body = await callTool("cw_list_note_types", {});

    expect(body.result?.isError).not.toBe(true);
    const url = new URL((fetchMock.mock.calls[0] as [string])[0]);
    expect(url.pathname.endsWith("/company/noteTypes")).toBe(true);
    expect(url.searchParams.get("fields")).toBe("id,name");
    expect(JSON.parse(body.result?.content?.[0]?.text ?? "")).toEqual([
      { id: 3, name: "Call" },
      { id: 5, name: "Meeting" },
    ]);
  });
});
