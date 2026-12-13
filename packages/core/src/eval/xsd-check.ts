/**
 * The `xml-schema` check: an XML body against an XML Schema (XSD 1.0), with no native library (eval/xsd.ts).
 *
 *   - { type: xml-schema, schemaFile: schemas/order.xsd }     # a file of the workspace; xs:include / xs:import beside it
 *   - { type: xml-schema, schema: "<xs:schema …>…</xs:schema>" }
 */
import { asText, registerCheck, res, target } from './check-registry.js';
import { compileXsd, validateXml, type CompiledXsd } from './xsd.js';

/** The compiled schemas by their text: a check runs for every response of a run. */
const xsdCache = new Map<string, CompiledXsd>(); // bounded: the 16 schemas used last

registerCheck('xml-schema', (cfg, ctx) => {
  const file = typeof cfg.schemaFile === 'string' && cfg.schemaFile.trim() ? cfg.schemaFile.trim() : undefined;
  let text = typeof cfg.schema === 'string' ? cfg.schema : undefined;
  try {
    if (text === undefined && file) {
      if (!ctx.readFile) return res(cfg, false, 'schemaFile can only be read inside a workspace; put the schema inline in "schema"');
      text = ctx.readFile(file);
    }
    if (!text?.trim()) return res(cfg, false, 'the xml-schema check needs schema: the XSD text, or schemaFile: a path in the workspace');
    if (!cfg.path && ctx.bodyTruncated) return res(cfg, false, `the body (${ctx.bodyBytes ?? 'more'} bytes) is larger than the kept preview, so it cannot be checked against the schema here`);
    const key = `${file ?? ''}\n${text}`;
    let compiled = xsdCache.get(key);
    if (!compiled) {
      // xs:include and xs:import: files beside the schema file (readFile refuses what is outside the workspace); a file in
      // another folder names its own includes from that folder, which the compiler has worked out
      const dir = file ? file.replace(/[^/\\]*$/, '') : '';
      const read = ctx.readFile;
      let readOthers = false;
      const resolve = (loc: string): string | undefined => {
        readOthers = true;
        if (/^[a-z][a-z0-9+.-]*:/i.test(loc)) return undefined; // a URL: schemas are not fetched
        try {
          return read!(dir + loc);
        } catch {
          return undefined;
        }
      };
      compiled = compileXsd(text, read ? { resolve, ...(file ? { location: file.slice(dir.length) } : {}) } : {});
      // (a schema made of several files is compiled each time: one of the other files may have changed)
      if (!readOthers) {
        if (xsdCache.size >= 16) xsdCache.delete(xsdCache.keys().next().value!);
        xsdCache.set(key, compiled);
      }
    }
    const max = Number(cfg.maxErrors) > 0 ? Number(cfg.maxErrors) : 20;
    const v = validateXml(cfg.path ? asText(target(cfg, ctx).value) : (ctx.text ?? ''), compiled, { maxErrors: max });
    const first = v.errors[0];
    const count = v.errors.length >= max ? `${max} or more` : String(v.errors.length);
    return res(cfg, v.valid, v.valid ? 'the XML matches the schema' : `${count} problem${v.errors.length === 1 ? '' : 's'} against the schema: ${first!.path}${first!.line ? ` (line ${first!.line})` : ''}: ${first!.message}`, {
      actual: v.errors.length,
      ...(v.errors.length ? { details: { problems: v.errors } } : {}),
    });
  } catch (e) {
    // the schema itself is wrong or uses something that is not read, or a content model is too ambiguous
    return res(cfg, false, (e as Error).message);
  }
});
