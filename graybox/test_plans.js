// graybox/test_plans.js — 舰长 AI / 战斗计划（规则 §13）自测
// 覆盖：计划装定 / 阶段触发 / 请示-批准 / 请示-驳回 / 超时默认 / 占位符解析 / CIC断链停计划
import { World, C, resetTrackCounter } from "./sim.js";
import { circularState } from "./physics.js";

let pass = 0, fail = 0;
function T(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
}

function mkWorld(seed = 21) {
  resetTrackCounter();
  const w = new World(seed);
  const a = circularState(C.MU, 1.35, 0);
  const b = circularState(C.MU, 1.5, 0.6);
  const s1 = w.addShip({ id: "A", name: "CAPT", side: "BLU", clsKey: "kestrel_dd", r: a.r, v: a.v });
  const s2 = w.addShip({ id: "E", name: "FOE", side: "RED", clsKey: "yunhan_ffg", r: b.r, v: b.v });
  return { w, s1, s2 };
}

// ── 1. 计划装定 + 第一阶段动作 ──
{
  const { w, s1 } = mkWorld();
  w.assignPlan(s1, { name: "测试计划", phases: [
    { name: "P0", roe: "HOLD", intents: [{ task: "HOLD" }], triggers: [] },
  ] });
  T("计划装定并进入 P0", s1.plan.idx === 0);
  T("计划 ROE 覆盖生效", s1.planRoe?.weapons === "HOLD");
  T("计划意图出解", s1.intent !== null && s1.intent.task === "HOLD");
}

// ── 2. 触发器：contact 驱动阶段转换 ──
{
  const { w, s1, s2 } = mkWorld(22);
  w.assignPlan(s1, { name: "T", phases: [
    { name: "P0", roe: "TIGHT", triggers: [{ when: "contact", conf: 0.5, goto: 1 }] },
    { name: "P1", roe: "FREE", triggers: [] },
  ] });
  // 初始无接触（敌舰冷态且在遮蔽几何外？r=1.5 vs 1.35 近距离，直接造接触）
  w.sides.BLU.contacts.set("E", { id: "E", label: "TRK-X", type: "SHIP", r: [...s2.r], v: [...s2.v], t: 0, conf: 1, ghost: false });
  for (let i = 0; i < 40; i++) w.step(); // 覆盖舰长反应延迟（2–10s 随机）
  T("contact 触发器驱动转换", s1.plan.idx === 1 && s1.planRoe.weapons === "FREE");
}

// ── 3. 请示-批准 ──
{
  const { w, s1, s2 } = mkWorld(23);
  w.sides.BLU.contacts.set("E", { id: "E", label: "TRK-1", type: "SHIP", r: [...s2.r], v: [...s2.v], t: 0, conf: 1, ghost: false });
  w.assignPlan(s1, { name: "T", phases: [
    { name: "P0", intents: [{ task: "INTERCEPT", targetId: "@nearest", params: { aggression: 0.5, arrival: "MATCH" } }],
      ask: { timeout: 30, default: "reject" }, triggers: [] },
  ] });
  T("请示挂起", s1.proposal !== null && s1.intent === null);
  const log = w.sides.BLU.log.map((l) => l.line).join("\n");
  T("请示电报含超时时长与默认值", log.includes("AWAITING HQ") && log.includes("DEFAULT REJECT"));
  w.acceptProposal(s1);
  T("批准后意图出解", s1.proposal === null && s1.intent !== null && s1.intent.task === "INTERCEPT");
  T("占位符 @nearest 解析", s1.intent.targetId === "E");
}

// ── 4. 请示-驳回（带 gotoReject）──
{
  const { w, s1 } = mkWorld(24);
  w.assignPlan(s1, { name: "T", phases: [
    { name: "P0", intents: [{ task: "HOLD" }], ask: { timeout: 30, default: "reject", gotoReject: 1 }, triggers: [] },
    { name: "P1", roe: "HOLD", triggers: [] },
  ] });
  w.rejectProposal(s1);
  T("驳回后转 gotoReject 阶段", s1.plan.idx === 1 && s1.intent === null);
}

// ── 5. 超时默认批准 ──
{
  const { w, s1, s2 } = mkWorld(25);
  w.sides.BLU.contacts.set("E", { id: "E", label: "TRK-1", type: "SHIP", r: [...s2.r], v: [...s2.v], t: 0, conf: 1, ghost: false });
  w.assignPlan(s1, { name: "T", phases: [
    { name: "P0", intents: [{ task: "HOLD" }], ask: { timeout: 20, default: "accept" }, triggers: [] },
  ] });
  for (let i = 0; i < 44; i++) w.step(); // 22s > 20s 超时
  T("超时自动批准", s1.proposal === null && s1.intent !== null);
}

// ── 6. CIC 重构期计划停摆 ──
{
  const { w, s1 } = mkWorld(26);
  w.assignPlan(s1, { name: "T", phases: [
    { name: "P0", triggers: [{ when: "attacked", within: 60, goto: 1 }] },
    { name: "P1", roe: "FREE", triggers: [] },
  ] });
  w.applyDamage(s1, 5, null, {}); // 被打 → attacked 条件成立
  w.applyDamage(s1, 200, null, { aimSys: "CIC", precise: true }); // 一杀 → 重构
  for (let i = 0; i < 4; i++) w.step();
  T("CIC 重构期计划不转阶段", s1.plan.idx === 0);
}

// ── 7. 零输入对局收敛（双方舰长自主打完）──
{
  const { buildWorld } = await import("./scenario.js");
  const { runBattle } = await import("./match.js");
  const w = runBattle({ seed: 7, orders: [], runTo: 3600, quiet: true });
  console.log(`  INFO  零输入对局: ${w.result} @ T+${Math.round(w.t / 60)}min, 阶段: ${w.phaseHistory.map((p) => p.phase).join("→")}`);
  T("零输入对局不再僵持（60min 内出结果）", w.result !== "STALEMATE");
  const proposals = [...w.sides.RED.log, ...w.sides.BLU.log].filter((l) => l.line.includes("请示"));
  T("对局中出现了请示与批复", proposals.length >= 2);
}

console.log(`\n═══ 舰长 AI 自测: ${pass} PASS / ${fail} FAIL ═══`);
process.exit(fail ? 1 : 0);
