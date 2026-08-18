// graybox/match.js — v0.0.1 对局运行器
// 战斗记录 = { seed, 场景, orders, 终局哈希 }；回放 = 确定性重跑（见 replay.js）
// 用法：node match.js [--to 秒] [--dump 秒] [--record path] [--export path]
import { World, C } from "./sim.js";
import { buildWorld } from "./scenario.js";
import { fmtT, keplerProp } from "./physics.js";
import { writeFileSync } from "node:fs";

// ── 指令脚本：{ t, side, ship?, type, ... } —— 对局的全部外部输入 ──
// type: INTENT / ROE / SNAPSHOT / MSG
export const orders = [
  // T+0：双方初始 ROE
  { t: 0, type: "ROE", side: "BLU", roe: { weapons: "TIGHT" } },
  { t: 0, type: "ROE", side: "RED", roe: { weapons: "FREE" } },
  { t: 0, type: "SNAPSHOT" },
  // BLU：T+207 侦获 TRK-1101（昆仑）逼近低轨 → 拉响，WEAPONS FREE，BARROW 拦截
  { t: 208, type: "ROE", side: "BLU", roe: { weapons: "FREE" } },
  { t: 210, type: "INTENT", side: "BLU", ship: "DDG2",
    intent: { task: "INTERCEPT", targetId: "KUNLUN", params: { aggression: 0.6, arrival: "MATCH" } } },
  // RED：昆仑临近近拱点，刹车交会空间站，转入持续缠斗
  { t: 225, type: "INTENT", side: "RED", ship: "KUNLUN",
    intent: { task: "RENDEZVOUS", targetId: "STA", params: { aggression: 0.5 } } },
  // RED：精卫第二轴到位后同样交会空间站
  { t: 272, type: "INTENT", side: "RED", ship: "JINGWEI",
    intent: { task: "RENDEZVOUS", targetId: "STA", params: { aggression: 0.4 } } },
  { t: 260, type: "SNAPSHOT" },
  { t: 340, type: "SNAPSHOT" },
  { t: 500, type: "SNAPSHOT" },
  // —— 中盘 T+520 起 ——
  // BLU：ARCLIGHT 从预备轨道压上，截击并速度匹配昆仑；BARROW 截击精卫
  { t: 520, type: "INTENT", side: "BLU", ship: "DDG1",
    intent: { task: "INTERCEPT", targetId: "KUNLUN", params: { aggression: 0.5, arrival: "MATCH" } } },
  { t: 545, type: "INTENT", side: "BLU", ship: "DDG2",
    intent: { task: "INTERCEPT", targetId: "JINGWEI", params: { aggression: 0.6, arrival: "MATCH" } } },
  // RED：弹药紧张，经济滑杆压低，双舰再次交会空间站补刀 CIC
  { t: 520, type: "INTENT", side: "RED", ship: "JINGWEI",
    intent: { task: "RENDEZVOUS", targetId: "STA", params: { aggression: 0.3 } } },
  { t: 530, type: "INTENT", side: "RED", ship: "KUNLUN",
    intent: { task: "RENDEZVOUS", targetId: "STA", params: { aggression: 0.3 } } },
  // —— 相持段：等在途意图完成后再下令 ——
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
export function runBattle({ seed = 7, orders, runTo = 3600, onTick = null, quiet = false }) {
  const w = buildWorld(seed);
  const sorted = [...orders].sort((a, b) => a.t - b.t);
  let oi = 0;
  while (w.t < runTo) {
    while (oi < sorted.length && sorted[oi].t <= w.t) {
      const o = sorted[oi++];
      if (o.type === "ROE") {
        w.sides[o.side].roe = o.roe;
        w.tg(o.side, `ROE SET // WEAPONS ${o.roe.weapons}`, `交战规则设定 // 开火权限：${o.roe.weapons === "FREE" ? "自由开火" : o.roe.weapons === "TIGHT" ? "有限还击" : "禁止开火"}`, "ROE");
      } else if (o.type === "INTENT") {
        const s = w.ship(o.ship);
        if (s) w.issueIntent(s, o.intent);
      } else if (o.type === "SNAPSHOT") {
        if (!quiet) w.snapshot();
      } else if (o.type === "MSG") {
        w.tgAll(o.en, o.zh, "HQ");
      }
    }
    w.step(C.DT);
    if (onTick) onTick(w);
    const sta = w.ship("STA");
    const redAlive = ["KUNLUN", "JINGWEI"].some((id) => { const s = w.ship(id); return !s.dead && s.systems.PROP > 0; });
    if (sta.dead) {
      w.setPhase("RESOLVED");
      w.result = "RED";
      w.tgAll("STATION KESTREL DESTROYED // RED VICTORY", "空间站KESTREL被摧毁 // 红方达成目标", "END");
      break;
    }
    if (!redAlive) {
      w.setPhase("RESOLVED");
      w.result = "BLU";
      w.tgAll("ALL RED UNITS NEUTRALIZED // BLU VICTORY", "红方编队全部丧失战斗力 // 蓝方守成", "END");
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
      fuel: +((s.fuel / C.CELL).toFixed(2)),
      sys: Object.fromEntries(Object.entries(s.systems).map(([k, v]) => [k, Math.round(v)])),
      intent: s.intent ? `${s.intent.task}:${s.intent.stage}` : null,
      sig: s.burnSig > w.t,
      dead: s.dead,
      ammo: s.station ? null : Math.round(s.ammo),
    })),
    contacts: ["BLU", "RED"].flatMap((side) =>
      [...w.sides[side].contacts.values()].map((c) => {
        const est = keplerProp(c.r, c.v, C.MU, w.t - c.t);
        return { side, id: c.id, label: c.label, conf: +c.conf.toFixed(2), ghost: c.ghost, p: est.r.map((x) => +x.toFixed(4)) };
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

  const frames = [];
  const w = runBattle({
    seed: 7, orders, runTo,
    onTick: (w) => { if (Math.round(w.t * 2) % 4 === 0) frames.push(sampleFrame(w)); }, // 每 2s 一帧
  });

  console.log("\n" + "═".repeat(78));
  console.log("FINAL STATE");
  w.snapshot();
  console.log(`\nRESULT: ${w.result}  @ ${fmtT(w.t)}   STATE-HASH: ${w.stateHash()}`);
  console.log(`PHASES: ${w.phaseHistory.map((p) => `${p.phase}@${fmtT(p.t)}`).join(" → ")}`);
  console.log("\n" + "═".repeat(78));
  console.log("COMBINED TRANSCRIPT (双终端对照)");
  console.log("═".repeat(78));
  console.log(w.transcript());

  if (recordPath) {
    const record = {
      version: "0.0.1",
      scenario: "terra-defense",
      seed: 7,
      orders,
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
      meta: { mu: C.MU, vRef: C.V_REF, cell: C.CELL, duration: +w.t.toFixed(1), result: w.result, hash: w.stateHash() },
      ships: w.ships.map((s) => ({ id: s.id, name: s.name, side: s.side, cls: s.cls, station: s.station, sysMax: s.sysMax })),
      frames,
      events,
    };
    writeFileSync(exportPath, "window.REPLAY=" + JSON.stringify(data) + ";\n");
    console.log(`可视化回放已导出: ${exportPath}  (${frames.length} 帧 / ${events.length} 事件)`);
  }
}
