// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import path from "node:path";

export function loadPromptTemplate(rootDir, name) {
  const promptPath = path.join(rootDir, "prompts", `${name}.md`);
  const raw = fs.readFileSync(promptPath, "utf8");
  return raw.replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/, "");
}

export function interpolateTemplate(template, variables) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => {
    return Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : "";
  });
}
