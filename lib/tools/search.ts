import { Type, type FunctionDeclaration } from "@google/genai";
import { getCounterToday, incrementCounterToday, log } from "../db";
import type { EnvConfig } from "../env";
import {
  formatUntrustedSearchResultsXml,
  webSearch,
  type SearchResult,
} from "../search";

export type SearchToolContext = {
  chatId?: string;
  messageId?: number;
  config: Pick<
    EnvConfig,
    | "ENABLE_SEARCH"
    | "MAX_SEARCHES_PER_DAY"
    | "SEARCH_PROVIDER"
    | "TAVILY_API_KEY"
    | "EXA_API_KEY"
    | "SEARCH_MAX_RESULTS"
  >;
  collectedResults: SearchResult[];
};

export const SEARCH_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "webSearch",
    description:
      "Search the public web for live facts, statistics, news, prices, or current events. Use this whenever Israel asks to search, google, look up, or verify online information (including follow-ups referencing <recent_chat_history>). NEVER call this for greetings ('hello', 'hey'), casual small talk, or private Telegram DM / Gmail requests.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description:
            "Clean, focused web search query. Fix typos and expand pronouns or references from <recent_chat_history> into a standalone search query.",
        },
      },
      required: ["query"],
    },
  },
];

/**
 * Executes the owner-only webSearch tool with kill/enable checks, daily cap enforcement,
 * counter/log accounting, and escaped <untrusted_search_results> output.
 */
export async function executeSearchTool(
  name: string,
  args: Record<string, unknown>,
  context: SearchToolContext,
): Promise<Record<string, unknown>> {
  if (name !== "webSearch") {
    throw new Error(`Unknown search tool: ${name}`);
  }

  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) {
    return { error: "Search query cannot be empty." };
  }

  if (!context.config.ENABLE_SEARCH) {
    await log(
      "search_disabled",
      `chat=${context.chatId ?? "unknown"} msg=${context.messageId ?? 0} via=tool`,
    );
    return { error: "Web search is currently disabled." };
  }

  const searchesToday = await getCounterToday("search");
  if (searchesToday >= context.config.MAX_SEARCHES_PER_DAY) {
    await log(
      "search_limit",
      `chat=${context.chatId ?? "unknown"} msg=${context.messageId ?? 0} searchesToday=${searchesToday} via=tool`,
    );
    return { error: "Search limit reached for today." };
  }

  let results: SearchResult[];
  try {
    results = await webSearch(query, context.config);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await log(
      "error",
      `chat=${context.chatId ?? "unknown"} msg=${context.messageId ?? 0} search provider=${context.config.SEARCH_PROVIDER} via=tool: ${errMsg}`,
    );
    return { error: "Search is unavailable right now." };
  }

  await incrementCounterToday("search");
  await log(
    "search",
    `chat=${context.chatId ?? "unknown"} msg=${context.messageId ?? 0} provider=${context.config.SEARCH_PROVIDER} results=${results.length} via=tool query=${query.slice(0, 120)}`,
  );

  context.collectedResults.push(...results);

  return {
    query,
    resultCount: results.length,
    untrustedResults: formatUntrustedSearchResultsXml(results),
  };
}
