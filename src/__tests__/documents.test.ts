import { describe, it, expect, vi, afterEach } from "vitest";
import worker from "../worker.js";
import { fileNameFromDisposition, MAX_DOWNLOAD_BYTES } from "../tools/documents.js";

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
  "X-CW-Company-Id": "example",
  "X-CW-Public-Key": "pub",
  "X-CW-Private-Key": "priv",
  "X-CW-Client-Id": "client-guid",
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

type ToolResult = { result?: { isError?: boolean; content?: Array<{ text?: string }> } };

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

describe("cw_search_documents", () => {
  it("queries /system/documents by record and returns id, title, fileName and lastUpdated", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse([
        {
          id: 7,
          title: "Quote",
          fileName: "quote.pdf",
          serverFileName: "abc123",
          owner: "jdoe",
          _info: { lastUpdated: "2026-11-30T12:00:00Z", updatedBy: "jdoe" },
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const body = await callTool("cw_search_documents", { recordId: 42 });

    expect(body.result?.isError).not.toBe(true);
    const url = new URL((fetchMock.mock.calls[0] as [string])[0]);
    expect(url.pathname.endsWith("/system/documents")).toBe(true);
    expect(url.searchParams.get("recordType")).toBe("Opportunity");
    expect(url.searchParams.get("recordId")).toBe("42");
    expect(JSON.parse(body.result?.content?.[0]?.text ?? "")).toEqual([
      { id: 7, title: "Quote", fileName: "quote.pdf", _info: { lastUpdated: "2026-11-30T12:00:00Z" } },
    ]);
  });

  it("passes an explicit recordType through", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    await callTool("cw_search_documents", { recordType: "Ticket", recordId: 5 });
    const url = new URL((fetchMock.mock.calls[0] as [string])[0]);
    expect(url.searchParams.get("recordType")).toBe("Ticket");
  });
});

describe("cw_download_document", () => {
  it("returns fileName, contentType and base64 from the download response", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(bytes, {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="quote.pdf"',
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const body = await callTool("cw_download_document", { id: 7 });

    expect(body.result?.isError).not.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [rawUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(rawUrl).pathname.endsWith("/system/documents/7/download")).toBe(true);
    expect((init.headers as Record<string, string>).Accept).toBe("*/*");
    expect(JSON.parse(body.result?.content?.[0]?.text ?? "")).toEqual({
      fileName: "quote.pdf",
      contentType: "application/pdf",
      base64: Buffer.from(bytes).toString("base64"),
    });
  });

  it("reads the file name from the document record when the header has none", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ id: 9, title: "Scope", fileName: "scope.docx" }));
    vi.stubGlobal("fetch", fetchMock);

    const body = await callTool("cw_download_document", { id: 9 });

    const url = new URL((fetchMock.mock.calls[1] as [string])[0]);
    expect(url.pathname.endsWith("/system/documents/9")).toBe(true);
    const parsed = JSON.parse(body.result?.content?.[0]?.text ?? "");
    expect(parsed.fileName).toBe("scope.docx");
    expect(parsed.contentType).toBe("application/octet-stream");
    expect(parsed.base64).toBe("AQID");
  });

  it("refuses a file over the size limit", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(new Uint8Array(MAX_DOWNLOAD_BYTES + 1), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const body = await callTool("cw_download_document", { id: 1 });

    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("limit");
  });

  it("reports a ConnectWise error without the response body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("secret upstream text", { status: 404 })),
    );
    const body = await callTool("cw_download_document", { id: 404 });
    expect(body.result?.isError).toBe(true);
    const text = body.result?.content?.[0]?.text ?? "";
    expect(text).toContain("/system/documents/404/download returned 404");
    expect(text).not.toContain("secret upstream text");
  });
});

describe("fileNameFromDisposition", () => {
  it("parses quoted, bare and RFC 5987 forms", () => {
    expect(fileNameFromDisposition('attachment; filename="a b.pdf"')).toBe("a b.pdf");
    expect(fileNameFromDisposition("attachment; filename=plain.txt")).toBe("plain.txt");
    expect(
      fileNameFromDisposition("attachment; filename=\"fallback.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf"),
    ).toBe("résumé.pdf");
    expect(fileNameFromDisposition("inline")).toBeUndefined();
    expect(fileNameFromDisposition(null)).toBeUndefined();
  });
});
