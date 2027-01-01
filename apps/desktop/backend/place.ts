/** What a request gets from the place it is saved in: the collection's and folders' variables, headers, settings and authorization. */
import { folderById, folderChain, folderVariables, inheritedAuthFor, withFolderDefaults, type AuthConfig, type CollectionFolder, type HttpSettings, type KeyValue } from '@testpion/core';
import type { Backend } from './backend.js';

type Context = ReturnType<Backend['context']>;
export interface Place {
  environment?: string;
  collectionId?: string;
  folderId?: string;
}

/** The context of a gRPC call or a connection: saved in a collection, but not one of its requests. */
export function placeContext(be: Backend, p: Place): Context {
  const ctx = be.context({ environment: p.environment, collectionId: p.collectionId });
  const found = ctx.collection && p.folderId ? folderById(ctx.collection, p.folderId) : undefined;
  const vars = folderVariables(found ? [...found.parents, found.folder] : []);
  if (Object.keys(vars).length) ctx.vars.setScope('request', vars);
  return ctx;
}

/** A GraphQL request with its collection's and folders' headers, settings and authorization (an unsaved one: the collection's); their variables are set. */
export function inCollection<R extends { headers?: KeyValue[]; settings?: HttpSettings; auth?: AuthConfig }>(ctx: Context, request: R, requestId: string | undefined): { request: R; folders: CollectionFolder[] } {
  const c = ctx.collection;
  const folders = c && requestId ? folderChain(c, requestId) : [];
  const vars = folderVariables(folders);
  if (Object.keys(vars).length) ctx.vars.setScope('request', vars);
  const inherits = !request.auth || request.auth.type === 'inherit';
  const auth = !inherits ? request.auth : c ? (requestId ? inheritedAuthFor(c, requestId) : c.auth) : undefined;
  return { request: withFolderDefaults({ ...request, auth: auth?.type === 'inherit' ? undefined : auth }, c, folders), folders };
}
