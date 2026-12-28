import { runGithubAction } from "./run.js";

const code = await runGithubAction();
process.exit(code);
