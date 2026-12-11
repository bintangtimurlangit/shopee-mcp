/** What every tool registration shares: the handler wrapper and common inputs. */
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  ShapeOutput,
  ZodRawShapeCompat,
} from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type {
  ServerNotification,
  ServerRequest,
  ToolAnnotations,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { spaceWrites } from '../api/client.js';
import { BASE_URL } from '../browser/session.js';
import { ToolError, withErrorHandling } from '../utils/errors.js';
import type { ToolOutput } from '../utils/errors.js';

/**
 * Register a tool whose handler returns the text to show; one that declares an
 * `outputSchema` returns `{ text, data }` instead, with `data` matching it.
 * Throw a ToolError (or let any error escape) to report a failure; see
 * withErrorHandling.
 */
export function tool<S extends ZodRawShapeCompat>(
  server: McpServer,
  name: string,
  config: {
    description: string;
    inputSchema: S;
    outputSchema?: ZodRawShapeCompat;
    annotations: ToolAnnotations;
  },
  handler: (
    args: ShapeOutput<S>,
    extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
  ) => Promise<string | ToolOutput>,
): RegisteredTool {
  const writes = config.annotations.readOnlyHint === false;
  // The SDK has validated `args` against `inputSchema` by the time this runs.
  return server.registerTool<ZodRawShapeCompat, ZodRawShapeCompat>(name, config, (args, extra) =>
    withErrorHandling(async () => {
      if (writes) await spaceWrites();
      return handler(args as ShapeOutput<S>, extra);
    }),
  );
}

/** Reads public Shopee data. */
export const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: true } as const;

/** An ID that is interpolated into a Shopee URL, so digits only. */
export const numericId = (description: string) =>
  z.string().regex(/^\d+$/, 'must be a numeric ID').describe(description);

export const limitArg = (max: number, fallback: number, noun: string) =>
  z
    .number()
    .int()
    .min(1)
    .max(max)
    .default(fallback)
    .describe(`Max ${noun}, 1-${max} (default: ${fallback})`);

/** Every product-scoped tool identifies the product the same way. */
export const productArgs = {
  shopId: numericId('Numeric shop ID (from search_products)').optional(),
  itemId: numericId('Numeric item/product ID (the 🆔 in search_products)').optional(),
  url: z
    .string()
    .url()
    .optional()
    .describe(
      `Full product URL, e.g. ${BASE_URL}/product/78730497/47060432055, instead of the IDs`,
    ),
};

export interface ProductIds {
  shopId: string;
  itemId: string;
}

/** Parse "shopId/itemId" out of a Shopee product URL, if present. */
export function parseProductUrl(url: string): ProductIds | null {
  // /product/<shopid>/<itemid>  OR  ...-i.<shopid>.<itemid>
  const m = url.match(/\/product\/(\d+)\/(\d+)/) ?? url.match(/-i\.(\d+)\.(\d+)/);
  return m ? { shopId: m[1], itemId: m[2] } : null;
}

/** A product reference as people write one: a product URL, or "shopId/itemId". */
export function parseProductRef(ref: string): ProductIds | null {
  const ids = /^\s*(\d+)\s*[/.,:\s]\s*(\d+)\s*$/.exec(ref);
  return ids ? { shopId: ids[1], itemId: ids[2] } : parseProductUrl(ref);
}

/** Resolve productArgs to IDs: explicit ones win, then the URL. */
export function requireProductIds(args: {
  shopId?: string;
  itemId?: string;
  url?: string;
}): ProductIds {
  const ids =
    args.shopId && args.itemId
      ? { shopId: args.shopId, itemId: args.itemId }
      : args.url
        ? parseProductUrl(args.url)
        : null;
  if (!ids)
    throw new ToolError('Please provide both `shopId` and `itemId`, or a full product `url`.');
  return ids;
}
