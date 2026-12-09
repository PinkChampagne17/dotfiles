import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const PLACEHOLDER_PATTERN = /__[A-Z0-9_]+__/g;

export const escapeXml = (value: string): string => {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
};

export const renderPlistTemplate = (
  template: string,
  replacements: Readonly<Record<string, string>>,
): string => {
  return template.replace(PLACEHOLDER_PATTERN, (token) => {
    const value = replacements[token];
    if (value === undefined) {
      throw new Error(`Unmapped plist template placeholder: ${token}`);
    }
    return escapeXml(value);
  });
};

const parseKeyValuePairs = (pairs: ReadonlyArray<string>): Readonly<Record<string, string>> => {
  return Object.fromEntries(
    pairs.map((pair) => {
      const separatorIndex = pair.indexOf("=");
      if (separatorIndex <= 0) {
        throw new Error(`Invalid template variable "${pair}"; expected KEY=VALUE`);
      }
      return [pair.slice(0, separatorIndex), pair.slice(separatorIndex + 1)] as const;
    }),
  );
};

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const [templatePath, targetPath, ...pairs] = process.argv.slice(2);
  if (templatePath === undefined || targetPath === undefined) {
    console.error("Usage: node render-plist.mts <template> <target> KEY=VALUE...");
    process.exit(1);
  }
  const template = fs.readFileSync(templatePath, "utf8");
  const rendered = renderPlistTemplate(template, parseKeyValuePairs(pairs));
  fs.writeFileSync(targetPath, rendered, { encoding: "utf8", mode: 0o644 });
}
