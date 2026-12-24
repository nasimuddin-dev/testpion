/**
 * MCP Apps (the extension io.modelcontextprotocol/ui, SEP-1865, revision 2026-01-26): a tool can name a page of its server
 * (`_meta.ui.resourceUri`, a ui:// resource) that a host shows with the tool's result. Here is what does not need a window:
 * which page a tool names, whether the page follows the extension, and the security policy it is shown with. The window's
 * part, the messages between the page and the host, is apps/desktop/src/lib/mcp-app-host.ts.
 */
import { ApsError } from '../../errors.js';

export const MCP_UI_EXTENSION = 'io.modelcontextprotocol/ui';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';
const MAX_PAGE = 10 * 1024 * 1024;

type WithMeta = { _meta?: Record<string, unknown> };
interface UiMeta {
  resourceUri?: unknown;
  visibility?: unknown;
  csp?: Partial<Record<CspField, unknown>>;
  permissions?: Record<string, unknown>;
  prefersBorder?: unknown;
}
const uiMeta = (x: WithMeta | undefined): UiMeta => {
  const ui = x?._meta?.ui;
  return ui && typeof ui === 'object' ? (ui as UiMeta) : {};
};

/** The page a tool names, if any (also under the flat key of the drafts). */
export function appOfTool(tool: WithMeta): string | undefined {
  const uri = uiMeta(tool).resourceUri ?? tool._meta?.['ui/resourceUri'];
  return typeof uri === 'string' && uri ? uri : undefined;
}

/** Who may call a tool: the model, its page, or both (the default). */
export function toolVisibility(tool: WithMeta): { model: boolean; app: boolean } {
  const v = uiMeta(tool).visibility;
  return Array.isArray(v) ? { model: v.includes('model'), app: v.includes('app') } : { model: true, app: true };
}

/** The tools a model may be offered: one that is only for its page is not among them. */
export const modelTools = <T extends object>(tools: T[]): T[] => tools.filter((t) => toolVisibility(t as WithMeta).model);

const CSP_FIELDS = ['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains'] as const;
type CspField = (typeof CSP_FIELDS)[number];
/** A web origin, with `*.` for its subdomains: nothing else goes into the policy (a `;` would start a directive of its own). */
const ORIGIN = /^(https?|wss?):\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:(\d{1,5}|\*))?\/?$/i;

export interface McpAppPolicy {
  csp: string;
  /** The sites the page may reach, by what for. */
  domains: Record<CspField, string[]>;
  /** What the server asked for that is not a web origin, and so was left out. */
  refused: string[];
}

/** The security policy of a page: closed, but for the sites its server declared. */
export function mcpAppPolicy(resource: WithMeta): McpAppPolicy {
  const asked = uiMeta(resource).csp;
  const refused: string[] = [];
  const domains = Object.fromEntries(
    CSP_FIELDS.map((f) => {
      const list = asked && Array.isArray(asked[f]) ? (asked[f] as unknown[]) : [];
      return [
        f,
        list.flatMap((d) => {
          if (typeof d === 'string' && ORIGIN.test(d)) return [d.replace(/\/$/, '')];
          refused.push(String(d));
          return [];
        }),
      ];
    }),
  ) as Record<CspField, string[]>;
  const src = (...x: string[]) => x.filter(Boolean).join(' ');
  const res = domains.resourceDomains.join(' ');
  const csp = [
    "default-src 'none'",
    src("script-src 'self' 'unsafe-inline'", res),
    src("style-src 'self' 'unsafe-inline'", res),
    src("img-src 'self' data: blob:", res),
    src("font-src 'self' data:", res),
    src("media-src 'self' data: blob:", res),
    domains.connectDomains.length ? `connect-src ${domains.connectDomains.join(' ')}` : "connect-src 'none'",
    domains.frameDomains.length ? `frame-src ${domains.frameDomains.join(' ')}` : "frame-src 'none'",
    src("base-uri 'self'", domains.baseUriDomains.join(' ')),
    "object-src 'none'",
    "form-action 'none'",
  ].join('; ');
  return { csp, domains, refused };
}

export interface McpAppPage extends McpAppPolicy {
  uri: string;
  html: string;
  /** Camera, microphone …: what the page would like to use. */
  permissions: string[];
  prefersBorder?: boolean;
}

/** The page behind a ui:// address, checked: it is there, it is HTML of this extension. */
export async function readMcpApp(session: { readResource(uri: string): Promise<{ contents: unknown[] }> }, uri: string): Promise<McpAppPage> {
  if (!uri.startsWith('ui://')) throw new ApsError('ProtocolError', `The tool's page is "${uri}": an MCP App's page has a ui:// address`);
  const contents = (await session.readResource(uri)).contents as Array<{ uri?: string; mimeType?: string; text?: string; blob?: string } & WithMeta>;
  const c = contents.find((x) => x.uri === uri) ?? contents[0];
  const html = c?.text ?? (c?.blob ? Buffer.from(c.blob, 'base64').toString('utf8') : '');
  if (!c || !html.trim()) throw new ApsError('ProtocolError', `The server gives no content for ${uri}`);
  if ((c.mimeType ?? '').replace(/\s+/g, '').toLowerCase() !== MCP_APP_MIME)
    throw new ApsError('ProtocolError', `${uri} has the type "${c.mimeType ?? 'none'}": the page of an MCP App must be ${MCP_APP_MIME}`);
  if (html.length > MAX_PAGE) throw new ApsError('ProtocolError', `${uri} is larger than ${MAX_PAGE / 1024 / 1024} MB`);
  const ui = uiMeta(c);
  return {
    uri,
    html,
    ...mcpAppPolicy(c),
    permissions: ui.permissions && typeof ui.permissions === 'object' ? Object.keys(ui.permissions) : [],
    ...(typeof ui.prefersBorder === 'boolean' ? { prefersBorder: ui.prefersBorder } : {}),
  };
}
