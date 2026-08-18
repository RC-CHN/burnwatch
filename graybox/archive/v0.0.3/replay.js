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
const runTo = args.includes("--to") ? Number(args[args.indexOf("--to") + 1]) : record.duration;

// 版本路由：旧版本记录用归档代码回放（规则 §3：记录与代码版本绑定）
// 注：v0.0.2 时代记录（撞击规则与导弹弹道学前）已在机制迭代中被取代，仅作历史留存。
const CURRENT_VERSION = "0.0.3";
if (record.version && record.version !== CURRENT_VERSION) {
  const arch = `./archive/v${record.version}/replay.js`;
  console.log(`记录版本 v${record.version} ≠ 当前 sim v${CURRENT_VERSION} → 请用归档回放：node graybox/archive/v${record.version}/replay.js ${recordPath}`);
  process.exit(2);
}

console.log(`回放记录: ${record.scenario} v${record.version} seed=${record.seed} orders=${record.orders.length}`);
const scen = record.scenario === "tianmen-assault" ? "tianmen" : "terra";
const w = runBattle({ seed: record.seed, orders: record.orders, runTo, quiet: true, scen });

const hash = w.stateHash();
const match = hash === record.finalHash;
console.log(`终局: ${w.result} @ ${fmtT(w.t)}`);
console.log(`阶段: ${w.phaseHistory.map((p) => `${p.phase}@${fmtT(p.t)}`).join(" → ")}`);
console.log(`哈希: ${hash}  vs 记录 ${record.finalHash}`);
console.log(match ? "PASS  确定性回放校验通过（有限状态机转移一致）" : "FAIL  回放分叉！");
process.exit(match ? 0 : 1);
