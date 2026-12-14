import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient } from "../api-client.js";
import { READ_ONLY } from "./annotations.js";

/**
 * Largest file cw_download_document returns. Base64 grows the payload by a
 * third, and the whole thing lands in the model's context, so a bigger file
 * is refused with its size rather than returned.
 */
export const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

interface CwDocument {
  id?: number;
  title?: string;
  fileName?: string;
  _info?: { lastUpdated?: string };
}

/**
 * The filename from a Content-Disposition header. Prefers the RFC 5987
 * `filename*=charset''value` form, then `filename="value"` / `filename=value`.
 */
export function fileNameFromDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (extended) {
    try {
      return decodeURIComponent(extended[2].trim().replace(/^"|"$/g, ""));
    } catch {
      // Fall through to the plain form.
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  if (plain) {
    const value = (plain[2] ?? plain[1]).trim();
    return value || undefined;
  }
  return undefined;
}

export function registerDocumentTools(server: McpServer, client: CwManageClient) {
  server.tool(
    "cw_search_documents",
    "List documents (file attachments) on a ConnectWise Manage record, e.g. an opportunity. Returns id, title, fileName and lastUpdated for each; pass an id to cw_download_document to get the file.",
    {
      recordType: z
        .string()
        .default("Opportunity")
        .describe(
          "ConnectWise document record type (default: Opportunity). Others include Ticket, Company, Contact, Project, Agreement, PurchaseOrder, SalesOrder",
        ),
      recordId: z.number().describe("ID of the record whose documents to list (e.g. the opportunity ID)"),
      page: z.number().optional().describe("Page number (default: 1)"),
      pageSize: z.number().optional().describe("Results per page (default: 25, max: 1000)"),
    },
    READ_ONLY,
    async ({ recordType, recordId, page, pageSize }) => {
      const result = await client.get<CwDocument[]>("/system/documents", {
        recordType,
        recordId,
        page: page ?? 1,
        pageSize: pageSize ?? 25,
      });
      const documents = (Array.isArray(result) ? result : []).map((doc) => ({
        id: doc.id,
        title: doc.title,
        fileName: doc.fileName,
        _info: { lastUpdated: doc._info?.lastUpdated },
      }));
      return { content: [{ type: "text", text: JSON.stringify(documents) }] };
    },
  );

  server.tool(
    "cw_download_document",
    `Download a ConnectWise Manage document by ID (from cw_search_documents). Returns {fileName, contentType, base64} with the file contents base64-encoded. Files over ${MAX_DOWNLOAD_BYTES / (1024 * 1024)} MiB are refused.`,
    {
      id: z.number().describe("Document ID"),
    },
    READ_ONLY,
    async ({ id }) => {
      const file = await client.download(`/system/documents/${id}/download`);

      if (file.bytes.byteLength > MAX_DOWNLOAD_BYTES) {
        return {
          content: [
            {
              type: "text",
              text: `Document ${id} is ${file.bytes.byteLength} bytes, over the ${MAX_DOWNLOAD_BYTES}-byte limit for cw_download_document.`,
            },
          ],
          isError: true,
        };
      }

      let fileName = fileNameFromDisposition(file.contentDisposition);
      if (!fileName) {
        // The download response did not name the file: read it from the document record.
        const doc = await client.get<CwDocument>(`/system/documents/${id}`);
        fileName = doc?.fileName ?? doc?.title ?? `document-${id}`;
      }

      const contentType = file.contentType?.split(";")[0].trim() || "application/octet-stream";
      const base64 = Buffer.from(file.bytes).toString("base64");

      return {
        content: [{ type: "text", text: JSON.stringify({ fileName, contentType, base64 }) }],
      };
    },
  );
}
