import { appendFile, writeFile } from "node:fs/promises";
import type { ActionResult } from "./types.js";

export async function writeActionOutputs(env: NodeJS.ProcessEnv, result: ActionResult): Promise<void> {
  const outputPath = env.GITHUB_OUTPUT;
  if (outputPath) {
    const lines = [
      `risk=${sanitizeOutput(result.risk)}`,
      `touched-services=${sanitizeOutput(result.touchedServices.join(","))}`,
      `downstream-services=${sanitizeOutput(result.downstreamServices.join(","))}`,
      `comment-id=${sanitizeOutput(result.commentId)}`,
      `report-path=${sanitizeOutput(result.reportPath)}`,
    ];
    await appendFile(outputPath, `${lines.join("\n")}\n`, "utf8");
  }

  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    await appendFile(summaryPath, `${result.markdown}\n`, "utf8");
  }
}

export async function writeReportFile(reportPath: string, markdown: string): Promise<void> {
  await writeFile(reportPath, markdown, "utf8");
}

function sanitizeOutput(value: string): string {
  return value.replace(/\r?\n/g, " ");
}
