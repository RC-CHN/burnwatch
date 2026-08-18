// graybox/match.js — v0.0.2 对局运行器
// 战斗记录 = { seed, 场景, orders, 终局哈希 }；回放 = 确定性重跑（见 replay.js）
// 用法：node match.js [--to 秒] [--dump 秒] [--record path] [--export path]
import { World, C } from "./sim.js";
import { buildWorld, SCENARIOS } from "./scenario.js";
import { WEAPONS } from "./data.js";
import { fmtT, keplerProp } from "./physics.js";
import { writeFileSync } from "node:fs";

// ── 指令脚本：{ t, side, ship?, type, ... } —— 对局的全部外部输入 ──
// type: INTENT / ROE / SNAPSHOT / MSG / PING / PROFILE / DOCTRINE / DESIGNATE
export const orders = [
  // T+0：双方初始 ROE
  { t: 0, type: "ROE", side: "BLU", roe: { weapons: "TIGHT" } },
  { t: 0, type: "ROE", side: "RED", roe: { weapons: "FREE", aim: "AUTO" } },
  { t: 0, type: "SNAPSHOT" },
  // BLU：T+207 侦获昆仑逼近低轨 → 拉响，WEAPONS FREE，BARROW 拦截
  { t: 208, type: "ROE", side: "BLU", roe: { weapons: "FREE", aim: "AUTO" } },
  { t: 210, type: "INTENT", side: "BLU", ship: "DDG2",
    intent: { task: "INTERCEPT", targetId: "KUNLUN", params: { aggression: 0.6, arrival: "MATCH" } } },
  // RED：昆仑临近近拱点，刹车交会空间站
  { t: 225, type: "INTENT", side: "RED", ship: "KUNLUN",
    intent: { task: "RENDEZVOUS", targetId: "STA", params: { aggression: 0.5 } } },
  { t: 272, type: "INTENT", side: "RED", ship: "JINGWEI",
    intent: { task: "RENDEZVOUS", targetId: "STA", params: { aggression: 0.4 } } },
  { t: 260, type: "SNAPSHOT" },
  { t: 340, type: "SNAPSHOT" },
  { t: 500, type: "SNAPSHOT" },
  // —— 中盘 ——
  { t: 520, type: "INTENT", side: "BLU", ship: "DDG1",
    intent: { task: "INTERCEPT", targetId: "KUNLUN", params: { aggression: 0.5, arrival: "MATCH" } } },
  { t: 545, type: "INTENT", side: "BLU", ship: "DDG2",
    intent: { task: "INTERCEPT", targetId: "JINGWEI", params: { aggression: 0.6, arrival: "MATCH" } } },
  { t: 520, type: "INTENT", side: "RED", ship: "JINGWEI",
    intent: { task: "RENDEZVOUS", targetId: "STA", params: { aggression: 0.3 } } },
  { t: 530, type: "INTENT", side: "RED", ship: "KUNLUN",
    intent: { task: "RENDEZVOUS", targetId: "STA", params: { aggression: 0.3 } } },
  { t: 645, type: "INTENT", side: "RED", ship: "KUNLUN",
    intent: { task: "SHADOW", targetId: "STA", params: { standoff: 0.05 } } },
  { t: 650, type: "INTENT", side: "RED", ship: "JINGWEI",
    intent: { task: "SHADOW", targetId: "STA", params: { standoff: 0.05 } } },
  { t: 655, type: "INTENT", side: "BLU", ship: "DDG1",
    intent: { task: "SHADOW", targetId: "KUNLUN", params: { standoff: 0.06 } } },
  { t: 660, type: "INTENT", side: "BLU", ship: "DDG2",
    intent: { task: "ORBIT", targetId: "TERRA", params: { altitude: 0.5 } } },
  { t: 700, type: "SNAPSHOT" },
  { t: 800, type: "SNAPSHOT" },
];

// 对局执行器（match 与 replay 共用）
export function runBattle({ seed = 7, orders, runTo = 3600, onTick = null, quiet = false, scen = "terra" }) {
  const w = SCENARIOS[scen](seed);
  const sorted = [...orders].sort((a, b) => a.t - b.t);
  let oi = 0;
  while (w.t < runTo) {
    while (oi < sorted.length && sorted[oi].t <= w.t) {
      const o = sorted[oi++];
      if (o.type === "ROE") {
        w.sides[o.side].roe = o.roe;
        w.tg(o.side, `ROE SET // WEAPONS ${o.roe.weapons} AIM ${o.roe.aim || "AUTO"}`,
          `交战规则设定 // 开火权限：${o.roe.weapons}${o.roe.aim ? " // 瞄准点：" + o.roe.aim : ""}`, "ROE");
      } else if (o.type === "INTENT") {
        const s = w.ship(o.ship);
        if (s) {
          if (o.then) s.intentQueue.push(...o.then);
          w.issueIntent(s, o.intent);
        }
      } else if (o.type === "PING") {
        const s = w.ship(o.ship);
        if (s) w.ping(s);
      } else if (o.type === "DOCTRINE") {
        const s = w.ship(o.ship);
        if (s) { Object.assign(s.doctrine, o.doctrine);
          w.tg(o.side, `${s.name} // DOCTRINE SET // ${JSON.stringify(o.doctrine)}`, `${s.name} // 条令更新`, "DOCTRINE"); }
      } else if (o.type === "RADI") {
        const s = w.ship(o.ship);
        if (s && s.systems.RADI > 0) { s.radDeployed = !!o.deployed;
          w.tg(o.side, `${s.name} // RADIATORS ${s.radDeployed ? "DEPLOYED" : "RETRACTED"}`, `${s.name} // 散热板${s.radDeployed ? "展开" : "收起"}`, "HEAT"); }
      } else if (o.type === "PLAN") {
        const s = w.ship(o.ship);
        if (s) w.assignPlan(s, o.plan);
      } else if (o.type === "ACCEPT") {
        const s = w.ship(o.ship);
        if (s) w.acceptProposal(s);
      } else if (o.type === "REJECT") {
        const s = w.ship(o.ship);
        if (s) w.rejectProposal(s);
      } else if (o.type === "SNAPSHOT") {
        if (!quiet) w.snapshot();
      } else if (o.type === "MSG") {
        w.tgAll(o.en, o.zh, "HQ");
      }
    }
    w.step(C.DT);
    if (onTick) onTick(w);
    // 胜负判定（规则 §11）：站毁 = 攻方胜；攻方全部丧失战斗力 = 守方胜
    const meta = w.scenMeta || { stationId: "STA", attackerSide: "RED", defenderSide: "BLU", attackerIds: ["KUNLUN", "JINGWEI"] };
    const sta = w.ship(meta.stationId);
    const ineff = (s) => s.dead || s.systems.WEPN <= 0 || s.systems.PROP <= 0;
    if (sta.dead) {
      w.setPhase("RESOLVED");
      w.result = meta.attackerSide;
      w.tgAll(`STATION ${sta.name} DESTROYED // ${meta.attackerSide} VICTORY`, `空间站${sta.name}被摧毁 // ${meta.attackerSide === "RED" ? "红" : "蓝"}方达成目标`, "END");
      break;
    }
    if (meta.attackerIds.every((id) => ineff(w.ship(id)))) {
      w.setPhase("RESOLVED");
      w.result = meta.defenderSide;
      w.tgAll(`ALL ATTACKERS NEUTRALIZED // ${meta.defenderSide} VICTORY`, `攻方编队全部丧失战斗力 // ${meta.defenderSide === "RED" ? "红" : "蓝"}方守成`, "END");
      break;
    }
  }
  if (!w.result) { w.setPhase("RESOLVED"); w.result = "STALEMATE"; }
  return w;
}

// ── 可视化帧采样（回放导出用）──
export function sampleFrame(w) {
  return {
    t: +w.t.toFixed(1),
    phase: w.phase,
    ships: w.ships.map((s) => ({
      id: s.id,
      p: s.r.map((x) => +x.toFixed(4)),
      v: s.v.map((x) => +x.toFixed(5)),
      fuel: +((s.fuel / C.CELL).toFixed(2)),
      sys: Object.fromEntries(Object.entries(s.systems).map(([k, v]) => [k, Math.round(v)])),
      heat: Math.round(s.heat), rad: s.radDeployed, ch: w.channels(s),
      intent: s.intent ? `${s.intent.task}:${s.intent.stage}` : null,
      sig: s.burnSig > w.t,
      dead: s.dead,
      mag: { ...s.magazine },
    })),
    missiles: w.missiles.filter((m) => !m.dead).map((m) => ({
      id: m.id, side: m.side, key: m.key, state: m.state, mode: m.mode,
      p: m.r.map((x) => +x.toFixed(4)),
      v: m.v.map((x) => +x.toFixed(5)),
      dvLeft: +((m.dvLeft / C.CELL).toFixed(2)), tgt: m.targetId,
      eta: Math.max(0, Math.round(m.deadline - w.t)),
    })),
    // 光束/曳光指示（每帧在效链路）与在飞动能弹丸（回放美术，规则 §15）
    beams: w.activeBeams.map((b) => ({
      from: b.from.map((x) => +x.toFixed(4)), to: b.to.map((x) => +x.toFixed(4)),
      kind: b.kind, side: b.side,
    })),
    shots: w.projectiles.map((pr) => ({
      fireT: +pr.fireT.toFixed(1), tImpact: +pr.tImpact.toFixed(1),
      from: pr.firePos.map((x) => +x.toFixed(4)), to: pr.aimPt.map((x) => +x.toFixed(4)),
      kind: pr.mountKey, side: w.ship(pr.shooterId)?.side,
    })),
    contacts: ["BLU", "RED"].flatMap((side) =>
      [...w.sides[side].contacts.values()].map((c) => {
        const est = keplerProp(c.r, c.v, C.MU, w.t - c.t);
        return { side, id: c.id, label: c.label, type: c.type, conf: +c.conf.toFixed(2), ghost: c.ghost, p: est.r.map((x) => +x.toFixed(4)) };
      })
    ),
  };
}

// ── CLI 入口 ──
const isMain = process.argv[1] && process.argv[1].endsWith("match.js");
if (isMain) {
  const args = process.argv.slice(2);
  const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const runTo = Number(arg("--to", 3600));
  const recordPath = arg("--record", null);
  const exportPath = arg("--export", null);
  // --zero：零输入对局（舰长计划自主交战，规则 §13.3 平衡工具）
  const zero = args.includes("--zero");
  const scen = arg("--scen", "terra");
  const seed = Number(arg("--seed", 7));
  const quiet = args.includes("--quiet"); // 批量平衡跑：只输出结果行
  const useOrders = zero ? [{ t: 0, type: "SNAPSHOT" }] : orders;

  const frames = [];
  const w = runBattle({
    seed, orders: useOrders, runTo, scen, quiet,
    onTick: (w) => { if (Math.round(w.t * 2) % 4 === 0) frames.push(sampleFrame(w)); },
  });

  if (quiet) { console.log(`seed=${seed} scen=${scen} RESULT: ${w.result} @ ${fmtT(w.t)} HASH: ${w.stateHash()}`); }
  else {
  console.log("\n" + "═".repeat(78));
  console.log("FINAL STATE");
  w.snapshot();
  console.log(`\nRESULT: ${w.result}  @ ${fmtT(w.t)}   STATE-HASH: ${w.stateHash()}`);
  console.log(`PHASES: ${w.phaseHistory.map((p) => `${p.phase}@${fmtT(p.t)}`).join(" → ")}`);
  console.log("\n" + "═".repeat(78));
  console.log("COMBINED TRANSCRIPT (双终端对照)");
  console.log("═".repeat(78));
  console.log(w.transcript());
  }

  if (recordPath) {
    const record = {
      version: "0.0.3",
      scenario: w.scenMeta?.name || "terra-defense",
      seed,
      orders: useOrders,
      duration: +w.t.toFixed(1),
      result: w.result,
      phases: w.phaseHistory,
      finalHash: w.stateHash(),
    };
    writeFileSync(recordPath, JSON.stringify(record, null, 1));
    console.log(`\n战斗记录已保存: ${recordPath}  (hash ${record.finalHash})`);
  }
  if (exportPath) {
    const events = ["BLU", "RED"].flatMap((side) =>
      w.sides[side].log.map((l) => ({ t: +l.t.toFixed(1), side, text: l.line }))
    ).sort((a, b) => a.t - b.t);
    const data = {
      meta: { mu: C.MU, vRef: C.V_REF, cell: C.CELL, version: w.version, duration: +w.t.toFixed(1), result: w.result, hash: w.stateHash(), scenario: w.scenMeta?.name || "terra-defense" },
      ships: w.ships.map((s) => ({ id: s.id, name: s.name, side: s.side, cls: s.cls, clsName: s.clsName, station: s.station, sysMax: s.sysMax, heatCap: s.heatCap })),
      weapons: Object.fromEntries(Object.entries(WEAPONS).map(([k, v]) => [k, v.names])),
      frames,
      events,
    };
    writeFileSync(exportPath, "window.REPLAY=" + JSON.stringify(data) + ";\n");
    console.log(`可视化回放已导出: ${exportPath}  (${frames.length} 帧 / ${events.length} 事件)`);
  }
}
