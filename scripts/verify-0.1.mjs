import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const command = process.platform === "win32" ? "npm.cmd" : "npm";
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME:process.env.HOME };
const run = (program,args) => spawnSync(program,args,{env,stdio:"ignore",shell:process.platform==="win32" && program===command}).status === 0;
const build = run(command,["run","build"]);
const checks = [
  { check:"TypeScript build", result:build?"pass":"fail" },
  { check:"Two-biller loopback quote, isolation, fulfillment and retry after restart", result:!build?"skipped":
    run(process.execPath,["--test","dist/test/sandbox-gate.test.js"])?"pass":"fail" },
  { check:"External provider real-box", result:"not-run" },
];
const git = (args) => { try { return execFileSync("git",args,{encoding:"utf8"}).trim(); } catch { return null; } };
const evidence = {mode:"mock",commit:git(["rev-parse","HEAD"]),workingTreeDirty:!!git(["status","--porcelain","--untracked-files=no"]),
  runtime:process.version,checks };
const file = process.argv[2] ?? "minutegate-0.1-evidence.json";
writeFileSync(file,JSON.stringify(evidence,null,2)+"\n",{flag:"wx"});
console.log("Wrote mock evidence to",file);
if(checks.some((entry)=>entry.result==="fail")) process.exitCode=1;
