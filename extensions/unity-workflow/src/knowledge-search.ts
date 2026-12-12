import path from "node:path";
import { Type } from "typebox";
import { runCommand } from "./io.js";
import { UNITY_KB } from "./knowledge.js";
import { jsonResult, stringValue, trim } from "./support.js";

export function knowledgeSearchTool() {
  const script = path.join(UNITY_KB, "Search-UnityKnowledge.ps1");
  return {
    name: "unity_kb_search",
    label: "Unity knowledge search",
    description:
      "Search the shared Unity knowledge base. Pass the symptom as query. This tool does not run an arbitrary shell command.",
    parameters: Type.Object(
      {
        query: Type.String({ description: "Exact error or symptom." }),
      },
      { additionalProperties: false },
    ),
    execute: async (_id: string, params: Record<string, unknown>) => {
      const extra = Object.keys(params).filter((key) => key !== "query");
      const query = stringValue(params.query)?.trim() ?? "";
      if (
        extra.length > 0 ||
        !query ||
        query.length > 500 ||
        /[\r\n\0]/.test(query) ||
        query.startsWith("-")
      ) {
        return jsonResult({ ok: false, reason: "unity_kb_search accepts only a single query." });
      }
      const result = await runCommand(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          script,
          "-Query",
          query,
        ],
        30_000,
      );
      return jsonResult({
        ok: result.code === 0,
        query,
        output: trim(`${result.stdout}\n${result.stderr}`),
      });
    },
  };
}
