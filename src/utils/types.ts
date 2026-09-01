/**
 * Insomnia Collection Types (Export Format v4)
 */

export interface InsomniaExport {
  _type: 'export';
  __export_format: 4;
  __export_date?: string;
  __export_source?: string;
  resources: InsomniaResource[];
}

export type InsomniaResource = InsomniaWorkspace | InsomniaRequestGroup | InsomniaRequest | InsomniaEnvironment;

/**
 * An Insomnia v4 environment resource. The base environment's `parentId`
 * points at the workspace; a sub-environment's `parentId` points at the
 * base environment's `_id` instead — both are flat siblings in `resources[]`,
 * distinguished only by which `_id` their `parentId` chains to.
 */
export interface InsomniaEnvironment {
  _id: string;
  _type: 'environment';
  parentId: string;
  name: string;
  data?: Record<string, unknown>;
  isPrivate?: boolean;
}

export interface InsomniaWorkspace {
  _id: string;
  _type: 'workspace';
  parentId: null | string;
  name: string;
  description?: string;
  scope?: 'collection' | 'design' | 'mock-server';
}

export interface InsomniaRequestGroup {
  _id: string;
  _type: 'request_group';
  parentId: string;
  name: string;
  description?: string;
  environment?: Record<string, string>;
}

export interface InsomniaRequest {
  _id: string;
  _type: 'request';
  parentId: string;
  name: string;
  method: string;
  url: string;
  description?: string;
  body?: InsomniaBody;
  headers?: InsomniaHeader[];
  parameters?: InsomniaParameter[];
  authentication?: InsomniaAuthentication;
  // Verified against Kong/insomnia's own request.ts model and a real export
  // fixture from Insomnia's own repo (packages/insomnia-inso/src/examples/
  // after-response.yml) — flat fields directly on the request resource.
  preRequestScript?: string;
  afterResponseScript?: string;
}

export interface InsomniaHeader {
  id?: string;
  name: string;
  value: string;
  disabled?: boolean;
}

export interface InsomniaParameter {
  id?: string;
  name: string;
  value: string;
  disabled?: boolean;
}

export interface InsomniaBody {
  mimeType?: string;
  text?: string;
  params?: InsomniaFormParam[];
}

export interface InsomniaFormParam {
  id?: string;
  name: string;
  value: string;
  type?: 'file' | 'text';
  disabled?: boolean;
}

export interface InsomniaAuthentication {
  type: string;
  // Bearer
  token?: string;
  prefix?: string;
  // Basic
  username?: string;
  password?: string;
  // API Key
  key?: string;
  value?: string;
  addTo?: 'header' | 'queryParams';
  // OAuth2 — just preserve token if available
  accessTokenUrl?: string;
  clientId?: string;
}

export function isInsomniaWorkspace(r: InsomniaResource): r is InsomniaWorkspace {
  return r._type === 'workspace';
}

export function isInsomniaRequestGroup(r: InsomniaResource): r is InsomniaRequestGroup {
  return r._type === 'request_group';
}

export function isInsomniaRequest(r: InsomniaResource): r is InsomniaRequest {
  return r._type === 'request';
}

export function isInsomniaEnvironment(r: InsomniaResource): r is InsomniaEnvironment {
  return r._type === 'environment';
}

/**
 * Insomnia Collection Types (Export Format v5 — newer Insomnia versions)
 *
 * Exported as YAML (or JSON) with a `type:` marker of the form
 * `<variant>.insomnia.rest/5.x` — `collection.insomnia.rest/5.0` for a plain
 * collection, `spec.insomnia.rest/5.0` for a collection that also carries a
 * linked OpenAPI spec (a real, common shape — confirmed via a real exported
 * fixture and Kong/insomnia's own v5-format PR), and potentially other
 * variants. All share the same `collection`/`environments`/`cookieJar`
 * top-level layout below; a `spec.insomnia.rest/` export additionally has a
 * `spec.contents` field holding the linked OpenAPI document, which this
 * importer doesn't need to read — the request/folder tree lives in
 * `collection` regardless of which variant it is. Unlike v4, there's no flat
 * `resources` array with `_type`/`parentId` — it's a nested tree under
 * `collection`, where folders are distinguished by having a `children` array
 * and requests by having `url`/`method`.
 */
export interface InsomniaV5Export {
  type: string; // e.g. "collection.insomnia.rest/5.0" or "spec.insomnia.rest/5.0"
  name: string;
  meta?: { id?: string; created?: number; modified?: number };
  collection?: InsomniaV5Item[];
  environments?: InsomniaV5Environment;
  // Present on a "spec.insomnia.rest/" export — the linked OpenAPI document.
  // Not consumed by this importer; only `collection`/`environments` matter.
  spec?: { contents?: unknown; meta?: { id?: string } };
}

/**
 * v5's environment shape — verified against a real export (TrueLayer's
 * public Insomnia collection): a single top-level `environments` object is
 * the "base" environment, holding zero or more named `subEnvironments`.
 * Unlike v4, there's no explicit workspace/base parentId chain to walk —
 * `data` (present only when that environment actually has variables) is a
 * flat map whose values aren't guaranteed to be strings (booleans show up
 * in real exports, e.g. `REQUIRE_JWS: true`).
 */
export interface InsomniaV5Environment {
  name: string;
  meta?: { id?: string; isPrivate?: boolean };
  data?: Record<string, unknown>;
  subEnvironments?: InsomniaV5Environment[];
}

export type InsomniaV5Item = InsomniaV5Folder | InsomniaV5RequestItem;

export interface InsomniaV5Folder {
  name: string;
  meta?: { id?: string };
  children: InsomniaV5Item[];
}

export interface InsomniaV5RequestItem {
  name: string;
  meta?: { id?: string };
  method: string;
  url: string;
  headers?: InsomniaHeader[];
  parameters?: InsomniaParameter[];
  body?: InsomniaBody;
  authentication?: InsomniaAuthentication;
  // v5 nests scripts under one field (camelCase, no "Script" suffix) instead
  // of v4's flat preRequestScript/afterResponseScript — verified against
  // Kong/insomnia's own insomnia-v5.ts converter source.
  scripts?: { preRequest?: string; afterResponse?: string };
}

export function isInsomniaV5Export(data: any): data is InsomniaV5Export {
  // Match any "<variant>.insomnia.rest/" type marker, not just
  // "collection.insomnia.rest/" — see the InsomniaV5Export doc comment above
  // for why a "spec.insomnia.rest/" export is just as real and uses the
  // exact same collection/environments layout.
  return !!data && typeof data.type === 'string' && /\.insomnia\.rest\//.test(data.type);
}

export function isInsomniaV5Folder(item: InsomniaV5Item): item is InsomniaV5Folder {
  return Array.isArray((item as InsomniaV5Folder).children);
}
