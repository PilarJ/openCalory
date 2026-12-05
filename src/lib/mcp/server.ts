import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  AddFoodEntrySchema,
  AddFoodEntryShape,
  AddWeightSchema,
  addFoodEntry,
  addWeight,
  DateSchema,
  deleteFoodEntry,
  getDayTotals,
  getDiary,
  getGoals,
  getWeightHistory,
  McpToolError,
  searchFoods,
  updateFoodEntry,
  UpdateFoodEntrySchema,
} from './tools';
import type { McpPrincipal } from './write-log';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

async function respond(run: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await run(), null, 2) }] };
  } catch (err: unknown) {
    if (err instanceof McpToolError || err instanceof z.ZodError) {
      const message = err instanceof z.ZodError ? err.issues.map((i) => i.message).join('; ') : err.message;
      return { content: [{ type: 'text', text: message }], isError: true };
    }
    console.error('[mcp] tool failed:', err instanceof Error ? err.message : err);
    return { content: [{ type: 'text', text: 'Internal error' }], isError: true };
  }
}

/** Builds a per-request MCP server whose tools only ever see `principal`'s data. */
export function createMcpServer(principal: McpPrincipal): McpServer {
  const server = new McpServer({ name: 'opencalory', version: '1.0.0' });
  const owner = principal.userId;
  const readOnly = { readOnlyHint: true };

  server.registerTool(
    'get_diary',
    {
      description: 'Food diary entries for a date range (inclusive, max 92 days).',
      inputSchema: { from: DateSchema, to: DateSchema.optional() },
      annotations: readOnly,
    },
    ({ from, to }) => respond(() => getDiary(owner, from, to ?? from))
  );
  server.registerTool(
    'get_day_totals',
    {
      description: 'Calorie and macro totals for a day versus the user goals.',
      inputSchema: { date: DateSchema },
      annotations: readOnly,
    },
    ({ date }) => respond(() => getDayTotals(owner, date))
  );
  server.registerTool(
    'search_foods',
    {
      description: 'Search the food catalogue (same one as the app). Use the returned id as catalogFoodId.',
      inputSchema: { query: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(30).default(10) },
      annotations: readOnly,
    },
    ({ query, limit }) => respond(() => searchFoods(query, limit))
  );
  server.registerTool(
    'get_weight_history',
    {
      description: 'Weight log entries, newest first.',
      inputSchema: {
        from: DateSchema.optional(),
        to: DateSchema.optional(),
        limit: z.number().int().min(1).max(365).default(60),
      },
      annotations: readOnly,
    },
    ({ from, to, limit }) => respond(() => getWeightHistory(owner, from, to, limit))
  );
  server.registerTool(
    'get_goals',
    {
      description: 'The user daily calorie and macro goals and meal slots.',
      inputSchema: {},
      annotations: readOnly,
    },
    () => respond(() => getGoals(owner))
  );

  server.registerTool(
    'add_food_entry',
    {
      description:
        'Log food. Give exactly one of catalogFoodId (amount in g/ml, or servings for per-serving foods) or custom (macros are totals for the given amount).',
      inputSchema: AddFoodEntryShape.shape,
    },
    (args) => respond(() => addFoodEntry(principal, AddFoodEntrySchema.parse(args)))
  );
  server.registerTool(
    'update_food_entry',
    {
      description: 'Edit a diary entry. Changing amount rescales its nutrition. Fails if the entry was deleted.',
      inputSchema: UpdateFoodEntrySchema.shape,
    },
    (args) => respond(() => updateFoodEntry(principal, UpdateFoodEntrySchema.parse(args)))
  );
  server.registerTool(
    'delete_food_entry',
    {
      description: 'Delete a diary entry.',
      inputSchema: { id: z.string().min(1).max(100) },
      annotations: { destructiveHint: true },
    },
    ({ id }) => respond(() => deleteFoodEntry(principal, id))
  );
  server.registerTool(
    'add_weight',
    {
      description: 'Record a body weight in kg (date defaults to today).',
      inputSchema: AddWeightSchema.shape,
    },
    (args) => respond(() => addWeight(principal, AddWeightSchema.parse(args)))
  );

  return server;
}
