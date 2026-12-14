import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CwManageClient } from "../api-client.js";
import { customFieldConditionsSchema } from "./custom-field-conditions.js";
import { ADDITIVE_WRITE, READ_ONLY } from "./annotations.js";

/** An opportunity note as returned by POST /sales/opportunities/{id}/notes. */
interface OpportunityNoteRecord {
  id?: number;
  opportunityId?: number;
  text?: string;
  type?: { id?: number; name?: string };
  flagged?: boolean;
  enteredBy?: string;
  _info?: Record<string, unknown>;
}

/** The fields a caller needs back from a created note. */
export function summarizeOpportunityNote(note: OpportunityNoteRecord) {
  return {
    id: note.id,
    opportunityId: note.opportunityId,
    type: note.type ? { id: note.type.id, name: note.type.name } : undefined,
    text: note.text,
    flagged: note.flagged,
    enteredBy: note.enteredBy,
    _info: {
      lastUpdated: note._info?.lastUpdated,
      updatedBy: note._info?.updatedBy,
    },
  };
}

export function registerOpportunityTools(server: McpServer, client: CwManageClient) {
  server.tool(
    "cw_search_opportunities",
    "Search sales opportunities in ConnectWise Manage. Use 'conditions' for CW query syntax (e.g. \"status/name = '1. Open'\", \"closedFlag = false\"). Filter on custom fields with 'customFieldConditions' (e.g. caption=\"Contract Type\" AND value=\"Managed\").",
    {
      conditions: z.string().optional().describe("ConnectWise conditions query string"),
      customFieldConditions: customFieldConditionsSchema,
      page: z.number().optional().describe("Page number (default: 1)"),
      pageSize: z.number().optional().describe("Results per page (default: 25, max: 1000)"),
      orderBy: z.string().optional().describe("Field to order by (e.g. 'id desc')"),
    },
    READ_ONLY,
    async ({ conditions, customFieldConditions, page, pageSize, orderBy }) => {
      const result = await client.get("/sales/opportunities", {
        conditions,
        customFieldConditions,
        page: page ?? 1,
        pageSize: pageSize ?? 25,
        orderBy,
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_get_opportunity",
    "Get a specific sales opportunity by ID.",
    {
      id: z.number().describe("Opportunity ID"),
    },
    READ_ONLY,
    async ({ id }) => {
      const result = await client.get(`/sales/opportunities/${id}`);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_search_opportunity_forecasts",
    "Search opportunity forecasts/revenue items for a specific opportunity.",
    {
      opportunityId: z.number().describe("Opportunity ID"),
      page: z.number().optional().describe("Page number (default: 1)"),
      pageSize: z.number().optional().describe("Results per page (default: 25, max: 1000)"),
    },
    READ_ONLY,
    async ({ opportunityId, page, pageSize }) => {
      const result = await client.get(`/sales/opportunities/${opportunityId}/forecast`, {
        page: page ?? 1,
        pageSize: pageSize ?? 25,
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_search_opportunity_notes",
    "Get notes on a specific sales opportunity.",
    {
      opportunityId: z.number().describe("Opportunity ID"),
      page: z.number().optional().describe("Page number (default: 1)"),
      pageSize: z.number().optional().describe("Results per page (default: 25, max: 1000)"),
    },
    READ_ONLY,
    async ({ opportunityId, page, pageSize }) => {
      const result = await client.get(`/sales/opportunities/${opportunityId}/notes`, {
        page: page ?? 1,
        pageSize: pageSize ?? 25,
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    "cw_create_opportunity_note",
    "Add a note to a sales opportunity. typeId is a note type ID from cw_list_note_types. Returns the created note: id, type, text, flagged and _info.lastUpdated / _info.updatedBy.",
    {
      opportunityId: z.number().int().positive().describe("Opportunity ID"),
      text: z.string().min(1).describe("Note text"),
      typeId: z.number().int().positive().describe("Note type ID (see cw_list_note_types)"),
      flagged: z.boolean().optional().describe("Flag the note (default: false)"),
    },
    ADDITIVE_WRITE,
    async ({ opportunityId, text, typeId, flagged }) => {
      const body: Record<string, unknown> = { text, type: { id: typeId } };
      if (flagged !== undefined) body.flagged = flagged;
      const note = await client.post<OpportunityNoteRecord>(
        `/sales/opportunities/${opportunityId}/notes`,
        body,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(summarizeOpportunityNote(note), null, 2) }],
      };
    },
  );

  server.tool(
    "cw_list_note_types",
    "List the note types defined in ConnectWise Manage (GET /company/noteTypes): each type's id and name. Use an id as typeId for cw_create_opportunity_note.",
    {},
    READ_ONLY,
    async () => {
      const types = await client.get<Array<{ id?: number; name?: string }>>("/company/noteTypes", {
        fields: "id,name",
        orderBy: "name asc",
        pageSize: 1000,
      });
      const list = (Array.isArray(types) ? types : []).map((t) => ({ id: t.id, name: t.name }));
      return { content: [{ type: "text", text: JSON.stringify(list, null, 2) }] };
    },
  );

  server.tool(
    "cw_search_sales_stages",
    "List sales pipeline stages in ConnectWise Manage.",
    {
      conditions: z.string().optional().describe("ConnectWise conditions query string"),
      page: z.number().optional().describe("Page number (default: 1)"),
      pageSize: z.number().optional().describe("Results per page (default: 25, max: 1000)"),
    },
    READ_ONLY,
    async ({ conditions, page, pageSize }) => {
      const result = await client.get("/sales/stages", {
        conditions,
        page: page ?? 1,
        pageSize: pageSize ?? 25,
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );
}
