// graybox/replay.js — 战斗记录回放与确定性校验
// 用法：node replay.js <record.json> [--to 秒]
// 回放 = 用记录中的 (seed, orders) 从头重跑；终局状态哈希一致即 FSM 确定性成立。
import { readFileSync } from "node:fs";
import { runBattle } from "./match.js";
import { fmtT } from "./physics.js";

const args = process.argv.slice(2);
const recordPath = args[0];
if (!recordPath) { console.error("usage: node replay.js <record.json> [--to 秒]"); process.exit(1); }

const record = JSON.parse(readFileSync(recordPath, "utf8"));
const runTo = args.includes("--to") ? Number(args[args.indexOf("--to") + 1]) : record.duration + 10;

console.log(`回放记录: ${record.scenario} v${record.version} seed=${record.seed} orders=${record.orders.length}`);
const w = runBattle({ seed: record.seed, orders: record.orders, runTo, quiet: true });

const hash = w.stateHash();
const match = hash === record.finalHash;
console.log(`终局: ${w.result} @ ${fmtT(w.t)}`);
console.log(`阶段: ${w.phaseHistory.map((p) => `${p.phase}@${fmtT(p.t)}`).join(" → ")}`);
console.log(`哈希: ${hash}  vs 记录 ${record.finalHash}`);
console.log(match ? "PASS  确定性回放校验通过（有限状态机转移一致）" : "FAIL  回放分叉！");
process.exit(match ? 0 : 1);
