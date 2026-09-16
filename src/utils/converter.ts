import yaml from 'js-yaml';
import type {
  InsomniaExport,
  InsomniaRequest,
  InsomniaBody,
  InsomniaResource,
  InsomniaV5Export,
  InsomniaV5Item,
  InsomniaV5Environment,
} from './types';
import {
  isInsomniaWorkspace,
  isInsomniaRequestGroup,
  isInsomniaRequest,
  isInsomniaEnvironment,
  isInsomniaV5Export,
  isInsomniaV5Folder,
} from './types';
import { getVoidenApiHelpers } from './useVoidenApiHelpers';
import { translateInsomniaScript } from './scriptTranslator';

/**
 * Convert an Insomnia pre-request/after-response script into a Voiden
 * pre_script/post_script block. Tries translateInsomniaScript() first — if
 * every line resolves to a recognized safe pattern (variable get/set,
 * response/request field access, simple `insomnia.expect(...).to.<matcher>`
 * assertions), the script ships live. Otherwise it's commented out in full
 * for manual review, since a partial/guessed translation is worse than none.
 */
function buildScriptBlock(type: 'pre_script' | 'post_script', script: string | undefined): any | null {
  if (!script || script.trim() === '') return null;

  const { body: translated, safe } = translateInsomniaScript(script);
  if (safe) {
    return { type, attrs: { uid: makeUid(), language: 'javascript', body: translated } };
  }

  const header = [
    '// Imported from an Insomnia insomnia.* script.',
    '// Commented out: Voiden scripts use the voiden.* API, not insomnia.*.',
    '// Review and adapt this logic, then uncomment — see the scripting skill docs.',
    '',
  ];
  const commented = script.split(/\r?\n/).map((line) => (line.trim() === '' ? '' : `// ${line}`));
  return { type, attrs: { uid: makeUid(), language: 'javascript', body: [...header, ...commented].join('\n') } };
}

// Insomnia's native template syntax is `{{ _.VAR }}` (a leading `_.`
// namespace plus surrounding whitespace), not Voiden's plain `{{VAR}}` — every
// header/query/path/multipart/body/auth/url value carried over from an
// Insomnia export needs this conversion, or the reference silently never
// resolves once imported.
function normalizeTemplateVars<T extends string | undefined>(text: T): T {
  if (!text) return text;
  return text.replace(/\{\{\s*_\.\s*([^}]+?)\s*\}\}/g, '{{$1}}') as T;
}

export function sanitizeName(name: string): string {
  return name
    .trim()
    .replace(/\/+/g, '-')
    .replace(/[^a-zA-Z0-9-\s]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
}

function convertAuthToHeaders(auth: InsomniaRequest['authentication']): Array<{ name: string; value: string }> {
  if (!auth || !auth.type || auth.type === 'none') return [];

  const headers: Array<{ name: string; value: string }> = [];

  if (auth.type === 'basic' && auth.username != null) {
    const credentials = `${auth.username}:${auth.password ?? ''}`;
    const encoded = btoa(credentials);
    headers.push({ name: 'Authorization', value: `Basic ${encoded}` });
  } else if ((auth.type === 'bearer' || auth.type === 'oauth2') && auth.token) {
    const prefix = auth.prefix ?? 'Bearer';
    headers.push({ name: 'Authorization', value: normalizeTemplateVars(`${prefix} ${auth.token}`) });
  } else if (auth.type === 'apikey' && auth.key && (auth.addTo === 'header' || !auth.addTo)) {
    // "—" fallback, never "" — the editor's ProseMirror engine rejects an
    // empty text node outright, silently discarding the whole block it's
    // in the next time the file is opened.
    headers.push({ name: auth.key, value: normalizeTemplateVars(auth.value) || '—' });
  }

  return headers;
}

const makeUid = () => Math.random().toString(36).slice(2, 10);

// Extract :paramName segments from the URL path (before query string)
function extractPathParams(url: string): string[] {
  const path = url.split('?')[0];
  const matches = [...path.matchAll(/:([a-zA-Z_][a-zA-Z0-9_]*)/g)];
  return [...new Set(matches.map(m => m[1]))];
}

// Convert Insomnia's colon-style path segments (:id) to Voiden's brace-style
// placeholders ({id}), e.g. "https://api.com/:id/:bye" -> "https://api.com/{id}/{bye}"
function convertColonPathParams(url: string): string {
  return url.replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, '{$1}');
}

type BodyType = 'json' | 'xml' | 'yaml' | 'binary' | 'text' | 'multipart' | 'skip';

// YAML: application/x-yaml · application/yaml · text/yaml · text/x-yaml
// Binary: application/octet-stream · application/binary · application/pdf ·
//         application/zip · application/x-zip-compressed · application/gzip ·
//         application/x-gzip · application/x-tar · application/x-rar-compressed ·
//         application/x-7z-compressed · image/* · video/* · audio/*
// Skip: application/x-www-form-urlencoded · application/graphql
function classifyBody(body: InsomniaBody): BodyType {
  const mime = body.mimeType ?? '';

  if (
    mime === 'application/x-www-form-urlencoded' ||
    mime === 'application/graphql'
  ) return 'skip';

  if (mime === 'multipart/form-data') return 'multipart';

  // YAML — all common variants contain 'yaml' or 'yml'
  if (mime.includes('yaml') || mime.includes('yml')) return 'yaml';

  // Text-based formats
  if (mime.includes('json')) return 'json';
  if (mime.includes('xml') || mime.includes('html')) return 'xml';
  if (mime === 'text/plain') return 'text';

  // Binary — major-type prefixes and known application binaries
  if (
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    mime === 'application/octet-stream' ||
    mime === 'application/binary' ||
    mime === 'application/pdf' ||
    mime === 'application/zip' ||
    mime === 'application/x-zip-compressed' ||
    mime === 'application/x-zip' ||
    mime === 'application/gzip' ||
    mime === 'application/x-gzip' ||
    mime === 'application/x-tar' ||
    mime === 'application/x-rar-compressed' ||
    mime === 'application/x-7z-compressed'
  ) return 'binary';

  // No declared mime — sniff the text content
  if (body.text) {
    const t = body.text.trim();
    if (t.startsWith('{') || t.startsWith('[')) return 'json';
    if (t.startsWith('<')) return 'xml';
  }

  if (body.params && body.params.length > 0) return 'multipart';

  return 'text';
}

// Return the actual MIME content-type string to embed in the block attrs
function resolveContentType(body: InsomniaBody, type: BodyType): string {
  if (body.mimeType && body.mimeType !== '') return body.mimeType;
  switch (type) {
    case 'json': return 'application/json';
    case 'xml': return 'application/xml';
    case 'yaml': return 'application/yaml';
    case 'text': return 'text/plain';
    default: return 'text/plain';
  }
}

export const convertInsomniaRequestToVoidenSchema = async (data: InsomniaRequest): Promise<string> => {
  try {
    const helpers = getVoidenApiHelpers();
    const blocks: any[] = [];

    console.log(`Converting request "${data.name}" (${data.method} ${data.url}) to Voiden schema...`);
    // 1. Method + URL
    blocks.push({
      type: 'request',
      content: [
        helpers.createMethodNode(data.method),
        helpers.createUrlNode(convertColonPathParams(normalizeTemplateVars(data.url))),
      ],
    });

    // 2. Headers (auth headers merged with request headers)
    const authHeaders = convertAuthToHeaders(data.authentication);
    const activeHeaders = (data.headers ?? []).filter(h => !h.disabled);
    // "—" fallback, never "" — a header/param can genuinely have no value
    // set, and the editor's ProseMirror engine rejects an empty text node
    // outright, silently discarding the whole block it's in.
    const allHeaders = [
      ...authHeaders.map(h => [h.name, h.value || '—'] as [string, string]),
      ...activeHeaders.map(h => [h.name, normalizeTemplateVars(h.value) || '—'] as [string, string]),
    ];
    if (allHeaders.length > 0) {
      blocks.push(helpers.createHeadersTableNode(allHeaders));
    }

    // 3. Path parameters — extracted from :paramName segments in the URL.
    // Insomnia carries no separate path-variable array with actual values,
    // so there's genuinely nothing but the name to put here — "—" rather
    // than "", same reasoning as above.
    const pathParams = extractPathParams(data.url);
    if (pathParams.length > 0) {
      blocks.push(
        helpers.createPathParamsTableNode(
          pathParams.map(p => [p, '—'] as [string, string])
        )
      );
    }

    // 4. Query parameters
    const activeParams = (data.parameters ?? []).filter(p => !p.disabled);
    if (activeParams.length > 0) {
      blocks.push(
        helpers.createQueryTableNode(
          activeParams.map(p => [p.name, normalizeTemplateVars(p.value) || '—'] as [string, string])
        )
      );
    }

    // 5. Body — url-encoded and graphql are skipped (not supported in Voiden blocks)
    if (data.body) {
      const body = data.body;
      const bodyType = classifyBody(body);
      console.log(`Classified body of request "${data.name}" as type "${bodyType}" based on MIME type "${body.mimeType}" and content analysis.`);
      if (bodyType !== 'skip') {
        const contentType = resolveContentType(body, bodyType);

        if (bodyType === 'binary') {
          console.warn(`Request "${data.name}" has a binary body. Voiden's API blocks don't support embedding binary content, so a placeholder file block will be created for manual attachment.`);
          blocks.push({ type: 'restFile', attrs: { uid: makeUid(), fieldName: 'file' } });
        } else if (bodyType === 'multipart') {
          const active = (body.params ?? []).filter(p => !p.disabled);
          if (active.length > 0) {
            blocks.push(
              helpers.createMultipartTableNode(
                active.map(p => [p.name, normalizeTemplateVars(p.value) || '—'] as [string, string])
              )
            );
          }
        } else if (body.text) {
          const text = normalizeTemplateVars(body.text);
          if (bodyType === 'yaml') {
            console.warn(`Request "${data.name}" has a YAML body. Since Voiden doesn't have a native YAML block, it will be imported as a plain text block with the content type set to "application/yaml". You may want to change the block type to "YAML Body" manually after import for better editing experience.`);
            blocks.push({
              type: "yml_body",
              attrs: { uid: makeUid(), importedFrom: "", contentType, body: String(text) },
            });
          } else if (bodyType === 'xml') {
            blocks.push(helpers.createXMLBodyNode(text, contentType));
          } else {
            blocks.push(helpers.createJsonBodyNode(text, contentType));
          }
        }
      }
    }

    // 6. Scripts — commented out unless every line resolves to a safe,
    // recognized pattern (see buildScriptBlock/scriptTranslator.ts)
    const preScriptBlock = buildScriptBlock('pre_script', data.preRequestScript);
    if (preScriptBlock) blocks.push(preScriptBlock);
    const postScriptBlock = buildScriptBlock('post_script', data.afterResponseScript);
    if (postScriptBlock) blocks.push(postScriptBlock);

    return helpers.convertBlocksToVoidFile(data.name, blocks);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to convert "${data.name}" (${data.method} ${data.url}): ${detail}`);
  }
};

export const createSingleFile = async (request: InsomniaRequest, currentPath: string, fileName: string) => {
  let content = await convertInsomniaRequestToVoidenSchema(request);
  if (request.description) {
    content += request.description;
  }
  const result = await (window as any).electron?.files?.createVoid(currentPath, fileName);
  if (result?.path) {
    await (window as any).electron?.files?.write(result.path, content);
  }
};

interface TreeNode {
  resource: InsomniaResource;
  children: TreeNode[];
}

function buildTree(resources: InsomniaResource[], parentId: string): TreeNode[] {
  return resources
    .filter(r => r.parentId === parentId)
    .map(r => ({
      resource: r,
      children: buildTree(resources, r._id),
    }));
}

export const countTotalRequests = (nodes: TreeNode[]): number => {
  let count = 0;
  for (const node of nodes) {
    if (isInsomniaRequest(node.resource)) count += 1;
    count += countTotalRequests(node.children);
  }
  return count;
};

export const processNodes = async (
  nodes: TreeNode[],
  currentPath: string,
  onProgress?: (current: number, total: number) => void,
  progressState = { current: 0, total: 0 },
  onError?: (itemName: string, error: unknown) => void,
  signal?: { cancelled: boolean },
) => {
  for (const node of nodes) {
    if (signal?.cancelled) return;

    const resource = node.resource;

    try {
      if (isInsomniaRequestGroup(resource)) {
        const folderName = sanitizeName(resource.name);
        const actualFolderName = await (window as any).electron?.files?.createDirectory(currentPath, folderName);
        const folderPath = `${currentPath}/${actualFolderName}`;
        await processNodes(node.children, folderPath, onProgress, progressState, onError, signal);
      } else if (isInsomniaRequest(resource)) {
        try {
          await createSingleFile(resource, currentPath, sanitizeName(resource.name));
        } catch (error) {
          onError?.(resource.name, error);
          progressState.current += 1;
          onProgress?.(progressState.current, progressState.total);
          continue;
        }
        progressState.current += 1;
        onProgress?.(progressState.current, progressState.total);
      }

      await new Promise(resolve => setTimeout(resolve, 20));
    } catch (error) {
      throw error;
    }
  }
};

// Flattens a v5 collection tree (folders/requests nested via `children`) into
// the same flat `InsomniaResource[]` shape the v4 importer already works with
// (_id/_type/parentId), so buildTree/processNodes/countTotalRequests need no
// v5-specific logic.
function normalizeV5ToResources(data: InsomniaV5Export): InsomniaResource[] {
  const resources: InsomniaResource[] = [];
  const rootId = data.meta?.id ?? 'wrk_root';

  resources.push({
    _id: rootId,
    _type: 'workspace',
    parentId: null,
    name: data.name,
  });

  let counter = 0;
  const nextId = (prefix: string) => `${prefix}_${counter++}`;

  const walk = (items: InsomniaV5Item[], parentId: string) => {
    for (const item of items) {
      if (isInsomniaV5Folder(item)) {
        const folderId = item.meta?.id ?? nextId('fld');
        resources.push({
          _id: folderId,
          _type: 'request_group',
          parentId,
          name: item.name,
        });
        walk(item.children, folderId);
      } else {
        resources.push({
          _id: item.meta?.id ?? nextId('req'),
          _type: 'request',
          parentId,
          name: item.name,
          method: item.method,
          url: item.url,
          headers: item.headers,
          parameters: item.parameters,
          body: item.body,
          authentication: item.authentication,
          preRequestScript: item.scripts?.preRequest,
          afterResponseScript: item.scripts?.afterResponse,
        });
      }
    }
  };

  walk(data.collection ?? [], rootId);

  return resources;
}

// Insomnia v4 exports are JSON with `_type: "export"`. Newer Insomnia versions
// (v5+) export YAML (or JSON) with a `type: <variant>.insomnia.rest/5.x` marker
// (e.g. "collection.insomnia.rest/5.0", or "spec.insomnia.rest/5.0" for one
// that also links an OpenAPI spec — see isInsomniaV5Export) and a nested
// `collection` tree instead of a flat `resources` array.
function parseInsomniaCollection(raw: string): { resources: InsomniaResource[]; v5Environments?: InsomniaV5Environment } {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = yaml.load(raw);
  }

  if (isInsomniaV5Export(parsed)) {
    const data = parsed as InsomniaV5Export;
    return { resources: normalizeV5ToResources(data), v5Environments: data.environments };
  }

  const data = parsed as InsomniaExport;
  if (data?._type === 'export' && Array.isArray(data.resources)) {
    return { resources: data.resources };
  }

  throw new Error('Unrecognized Insomnia export format (expected v4 JSON or v5 YAML/JSON)');
}

interface ExtractedEnvironment {
  name: string;
  variables: { key: string; value: string }[];
}

// Coerce non-string values (v5 exports carry real booleans, e.g.
// REQUIRE_JWS: true) to strings — Voiden's env YAML is a flat string map.
function stringifyEnvValue(v: unknown): string {
  return typeof v === 'string' ? v : JSON.stringify(v);
}

function dataToVariables(data: Record<string, unknown> | undefined): { key: string; value: string }[] {
  // An environment variable's own value can itself reference another
  // variable (e.g. base_url: "{{ _.host }}/api") — normalize that nested
  // reference too, same as any header/body/url value.
  return Object.entries(data ?? {}).map(([key, value]) => ({ key, value: normalizeTemplateVars(stringifyEnvValue(value)) }));
}

/**
 * v4: environment resources are flat siblings in `resources[]` — the base
 * environment's parentId is the workspace's own _id, and each sub-
 * environment's parentId is the base environment's _id (or another
 * environment's, in principle, though real exports are rarely deeper than
 * one level) — walk recursively rather than assume exactly 2 levels.
 */
function extractV4Environments(resources: InsomniaResource[], rootId: string): ExtractedEnvironment[] {
  const envs = resources.filter(isInsomniaEnvironment);
  const found: ExtractedEnvironment[] = [];
  const walk = (parentId: string) => {
    for (const env of envs) {
      if (env.parentId !== parentId) continue;
      const variables = dataToVariables(env.data);
      if (variables.length > 0) found.push({ name: env.name, variables });
      walk(env._id);
    }
  };
  walk(rootId);
  return found;
}

/**
 * v5: a single top-level `environments` object is the base environment,
 * holding zero or more named `subEnvironments` — each becomes its own
 * independent Voiden environment node (there's no API to nest them under a
 * parent the way Voiden's own env YAML supports `children`, so the
 * base/sub relationship isn't preserved, only the flat set of names).
 */
function extractV5Environments(env: InsomniaV5Environment | undefined): ExtractedEnvironment[] {
  if (!env) return [];
  const found: ExtractedEnvironment[] = [];
  const walk = (node: InsomniaV5Environment) => {
    const variables = dataToVariables(node.data);
    if (variables.length > 0) found.push({ name: node.name, variables });
    for (const sub of node.subEnvironments ?? []) walk(sub);
  };
  walk(env);
  return found;
}

async function importExtractedEnvironments(envs: ExtractedEnvironment[]): Promise<number> {
  let imported = 0;
  for (const env of envs) {
    await (window as any).electron?.env?.extendEnvs(`${env.name} environment`, env.variables, env.name);
    imported += env.variables.length;
  }
  return imported;
}

export const importInsomniaCollection = async (
  collectionJson: string,
  activeProject: string,
  onProgress?: (current: number, total: number) => void,
  onError?: (itemName: string, error: unknown) => void,
  signal?: { cancelled: boolean },
) => {
  if (!activeProject) {
    throw new Error('No active project found');
  }

  const { resources, v5Environments } = parseInsomniaCollection(collectionJson);

  const workspaces = resources.filter(isInsomniaWorkspace);
  if (workspaces.length === 0) {
    throw new Error('No workspace found in Insomnia export');
  }

  let importedVariableCount = 0;

  for (const workspace of workspaces) {
    if (signal?.cancelled) break;

    const tree = buildTree(resources, workspace._id);
    const totalItems = countTotalRequests(tree);
    const progressState = { current: 0, total: totalItems };

    const rootFolderName = sanitizeName(workspace.name);
    const actualRootFolderName = await (window as any).electron?.files?.createDirectory(activeProject, rootFolderName);
    const rootPath = `${activeProject}/${actualRootFolderName}`;

    if (workspace.description) {
      const result = await (window as any).electron?.files?.createVoid(rootPath, rootFolderName);
      if (result?.path) {
        await (window as any).electron?.files?.write(result.path, workspace.description);
      }
    }

    await processNodes(tree, rootPath, onProgress, progressState, onError, signal);

    // v4: environments hang off this workspace in the flat resources[] array.
    importedVariableCount += await importExtractedEnvironments(extractV4Environments(resources, workspace._id));
  }

  // v5: environments live in one dedicated top-level field, not per-workspace.
  if (v5Environments) {
    importedVariableCount += await importExtractedEnvironments(extractV5Environments(v5Environments));
  }

  return {
    success: true,
    message: importedVariableCount > 0
      ? `Collection imported successfully (${importedVariableCount} environment variable(s) imported)`
      : 'Collection imported successfully',
  };
};
