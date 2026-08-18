// graybox/sim.js — 灰盒模拟核心 v0.0.1
// 全部规则记录在 doc/development/rules_v0.0.1.md，改这里必须改文档。
import { V, keplerProp, lambert, elements, fmtT } from "./physics.js";
import { createHash } from "node:crypto";

// ── 全局常数（规则文档 §2）──
export const C = {
  MU: 0.01, // DU^3/s^2
  CELL: 0.05, // 1 格燃料 = 0.05 DU/s Δv
  FUEL_CELLS: 5,
  A_MAX: 0.004, // DU/s^2（1 格 ≈ 12.5s 点火）
  W_RANGE: 0.08, // 武器射程 DU
  W_DPS: 12, // 满额系统损伤点/秒
  W_AMMO: 100, // 弹药深度（点）
  AMMO_PER_DMG: 0.5, // 每造成 1 点损伤消耗弹药
  V_REF: Math.sqrt(0.01 / 1.35), // 参考速度 = LEO 圆轨道速度
  STA_RANGE: 0.05,
  STA_DPS: 6,
  SENSOR_SHIP: 1.2, // 冷目标探测距离 DU
  SENSOR_STA: 2.0,
  CONF_DECAY_T: 90, // 置信度衰减时间常数 s
  CONF_FIRE: 0.35, // 开火所需最低置信度
  CONF_LOST: 0.05, // 低于此接触丢失
  DT: 0.5, // 逻辑步长 s
};

// 确定性 RNG
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let trackCounter = { BLU: 1100, RED: 900 };

export class World {
  constructor(seed = 1) {
    this.t = 0;
    this.ships = [];
    this.rng = mulberry32(seed);
    // 游戏级阶段状态机：DEPLOY → CONTACT → ENGAGED → RESOLVED（规则 §3）
    this.phase = "DEPLOY";
    this.phaseHistory = [{ t: 0, phase: "DEPLOY" }];
    this.result = null;
    this.sides = {
      BLU: { roe: { weapons: "TIGHT" }, contacts: new Map(), log: [] },
      RED: { roe: { weapons: "TIGHT" }, contacts: new Map(), log: [] },
    };
  }

  setPhase(p, en, zh) {
    if (this.phase === p) return;
    const order = ["DEPLOY", "CONTACT", "ENGAGED", "RESOLVED"];
    if (order.indexOf(p) <= order.indexOf(this.phase)) return; // 只前进
    this.phase = p;
    this.phaseHistory.push({ t: this.t, phase: p });
    this.tgAll(`PHASE → ${p}${en ? " // " + en : ""}`, `阶段转换 → ${p}${zh ? " // " + zh : ""}`, "FSM");
  }

  addShip({ id, name, side, cls, r, v, station = false }) {
    const sysMax = station ? 200 : 100;
    const s = {
      id, name, side, cls, station,
      seg: { r0: [...r], v0: [...v], t0: 0 },
      r: [...r], v: [...v],
      fuel: station ? 0 : C.CELL * C.FUEL_CELLS,
      fuelMax: C.CELL * C.FUEL_CELLS,
      systems: { PROP: sysMax, SENS: sysMax, WEPN: sysMax, CIC: sysMax },
      sysMax,
      ammo: station ? Infinity : C.W_AMMO,
      intent: null,
      burnSig: -1, // 信号暴露窗口截止时刻（规则 §4/§5）
      dead: false,
      lastFiredAt: -999,
      firingTarget: null,
    };
    this.ships.push(s);
    return s;
  }

  ship(id) { return this.ships.find((s) => s.id === id); }

  // ── 电报（双语：BLU 英语简报腔 / RED 中文公文腔）──
  tg(side, en, zh, tag = "") {
    const line = `${fmtT(this.t)}  ${tag ? tag + " // " : ""}${side === "BLU" ? en : zh}`;
    this.sides[side].log.push({ t: this.t, line });
  }
  tgAll(en, zh, tag = "") { this.tg("BLU", en, zh, tag); this.tg("RED", en, zh, tag); }

  // ── 状态查询：任意船在任意时刻的位置（解析外推）──
  stateAt(s, t) {
    return keplerProp(s.seg.r0, s.seg.v0, C.MU, t - s.seg.t0);
  }

  cells(s) { return s.fuel / C.CELL; }

  canManeuver(s) { return !s.dead && s.systems.PROP > 0 && s.fuel > 1e-6; }

  // ══════════ 意图层（任务/参数/对象） ══════════
  // intent = { task, targetId?, params:{}, stage, plan?, solves, lastSolve }
  issueIntent(s, intent) {
    if (!this.canManeuver(s)) {
      this.tg(s.side, `${s.name} // INTENT REJECTED // NO PROP/FUEL`,
        `${s.name} // 意图驳回 // 推进不可用或推进剂耗尽`);
      return null;
    }
    s.intent = { ...intent, stage: "SOLVE", plan: null, solves: 0, lastSolve: -999 };
    return s.intent;
  }

  // 取目标的本方航迹估值（解算只能用情报，不能用真值）
  trackOf(side, targetId) {
    const c = this.sides[side].contacts.get(targetId);
    if (!c) return null;
    const p = keplerProp(c.r, c.v, C.MU, this.t - c.t);
    return { ...p, conf: c.conf, ghost: c.ghost, label: c.label };
  }

  solveIntent(s) {
    const it = s.intent;
    it.solves++; it.lastSolve = this.t;
    const t0 = this.t;
    let plan = null;

    if (it.task === "INTERCEPT" || it.task === "RENDEZVOUS") {
      const match = it.task === "RENDEZVOUS" || it.params.arrival === "MATCH";
      const agg = it.params.aggression ?? 0.5;
      const trk = this.trackOf(s.side, it.targetId);
      if (!trk) { this.intentFail(s, "NO TRACK", "无航迹"); return; }
      // 规则 §4：目标正在点火时不出解（中段状态不在最终圆锥曲线上，外推必失真）
      const cRaw = this.sides[s.side].contacts.get(it.targetId);
      if (cRaw && cRaw.burning) {
        if (!it._waitLogged) {
          it._waitLogged = true;
          this.tg(s.side, `${s.name} // SOLUTION PENDING // TARGET BURN IN PROGRESS`,
            `${s.name} // 暂缓解算 // 目标正在机动，待其熄火`, "INTENT");
        }
        it.lastSolve = this.t; // 抑制重复告警与stale循环
        return;
      }
      it._waitLogged = false;
      const dep = keplerProp(s.r, s.v, C.MU, 5); // 点火时刻自身位置（规则 §4：解算基准点）
      let best = null;
      for (let i = 0; i < 48; i++) {
        const tof = 25 + (i / 47) ** 1.3 * 680;
        // 目标外推必须覆盖 点火延迟5s + 飞行时间（规则 §4）
        const tgt = keplerProp(trk.r, trk.v, C.MU, 5 + tof);
        const sol = lambert(C.MU, dep.r, tgt.r, tof);
        if (!sol) continue;
        // 规则 §4：拒绝双曲线转移解（逃逸轨道不构成战术截击）
        const eT = V.dot(sol.v1, sol.v1) / 2 - C.MU / V.norm(dep.r);
        if (eT >= 0) continue;
        const dv1 = V.norm(V.sub(sol.v1, dep.v));
        const arrRel = V.norm(V.sub(sol.v2, tgt.v));
        const dv2 = match ? arrRel : 0;
        const dv = dv1 + dv2;
        if (dv > s.fuel * 0.98) continue;
        const score = agg * (tof / 700) + (1.25 - agg) * (dv / s.fuelMax) * 2.0;
        if (!best || score < best.score)
          best = { score, tof, dv1, dv2, dv, arrRel, v1: sol.v1, tgtLast: tgt };
      }
      if (!best) { this.intentFail(s, "NO SOLUTION IN FUEL", "推进剂预算内无解"); return; }
      plan = { ...best, burnT: t0 + 5, tArrive: t0 + 5 + best.tof, match };
      const exp = best.dv1 > C.CELL ? "HIGH" : best.dv1 > 0.4 * C.CELL ? "MED" : "LOW";
      this.tg(s.side,
        `${s.name} // QUOTE ${it.task} ${trk.label} // DV ${(best.dv / C.CELL).toFixed(2)} GRID // TOF ${fmtT(best.tof).slice(2)} // ARR REL ${(best.arrRel / C.V_REF).toFixed(2)} // EXP ${exp}`,
        `${s.name} // 决心草案 ${it.task === "RENDEZVOUS" ? "交会" : "截击"}${trk.label} // 速度增量${(best.dv / C.CELL).toFixed(2)}格 // 耗时${Math.round(best.tof)}秒 // 抵近相对速度${(best.arrRel / C.V_REF).toFixed(2)} // 暴露${exp === "HIGH" ? "高" : exp === "MED" ? "中" : "低"}`,
        "INTENT");
      if (trk.ghost) this.tg(s.side, `${s.name} // CAUTION // SOLUTION VS GHOST TRACK CONF ${trk.conf.toFixed(2)}`,
        `${s.name} // 注意 // 解算基于幽灵航迹，置信度${trk.conf.toFixed(2)}`, "INTEL");
    }

    else if (it.task === "ORBIT") {
      const rT = 1 + (it.params.altitude ?? 0.35);
      let best = null;
      const vcT = Math.sqrt(C.MU / rT);
      for (let j = 0; j < 24; j++) {
        const ph = (j / 24) * 2 * Math.PI;
        const pt = [rT * Math.cos(ph), rT * Math.sin(ph), 0];
        for (const k of [0.4, 0.7, 1.0, 1.5, 2.2]) {
          const tH = Math.PI * Math.sqrt(((V.norm(s.r) + rT) / 2) ** 3 / C.MU);
          const tof = tH * k;
          const depO = keplerProp(s.r, s.v, C.MU, 5);
          const sol = lambert(C.MU, depO.r, pt, tof);
          if (!sol) continue;
          const eT = V.dot(sol.v1, sol.v1) / 2 - C.MU / V.norm(depO.r);
          if (eT >= 0) continue;
          const vCirc = [-vcT * Math.sin(ph), vcT * Math.cos(ph), 0];
          const dv = V.norm(V.sub(sol.v1, depO.v)) + V.norm(V.sub(vCirc, sol.v2));
          if (dv > s.fuel * 0.98) continue;
          if (!best || dv < best.dv) best = { dv, tof, v1: sol.v1, arrRel: 0 };
        }
      }
      if (!best) { this.intentFail(s, "NO SOLUTION", "无解"); return; }
      plan = { ...best, burnT: t0 + 5, tArrive: t0 + 5 + best.tof, match: true };
      this.tg(s.side,
        `${s.name} // QUOTE ORBIT ALT ${(it.params.altitude ?? 0.35).toFixed(2)} // DV ${(best.dv / C.CELL).toFixed(2)} GRID // TOF ${Math.round(best.tof)}s`,
        `${s.name} // 决心草案 入轨 高度${(it.params.altitude ?? 0.35).toFixed(2)} // 速度增量${(best.dv / C.CELL).toFixed(2)}格 // 耗时${Math.round(best.tof)}秒`, "INTENT");
    }

    else if (it.task === "PLANE_CHANGE") {
      const dInc = ((it.params.inclination ?? 10) * Math.PI) / 180;
      const vmag = V.norm(s.v);
      const dv = 2 * vmag * Math.sin(dInc / 2);
      if (dv > s.fuel * 0.98) { this.intentFail(s, "NO FUEL", "推进剂不足"); return; }
      const h = V.hat(V.cross(s.r, s.v));
      const tang = V.hat(s.v);
      // 新速度 = v 绕 r 轴旋转 dInc：v' = v·cos(dInc) + (r̂×v)·sin(dInc) 的法向合成
      const nrm = V.hat(V.cross(V.cross(s.r, s.v), s.v)); // 轨道面内垂直 v 向外
      const vNew = V.add(V.scale(tang, vmag * Math.cos(dInc)), V.scale(h, vmag * Math.sin(dInc)));
      plan = { dv, v1: vNew, tof: 0, burnT: t0 + 5, tArrive: t0 + 5, match: false, arrRel: 0 };
      this.tg(s.side,
        `${s.name} // QUOTE PLANE CHANGE ${(it.params.inclination ?? 10)}° // DV ${(dv / C.CELL).toFixed(2)} GRID // EXP HIGH`,
        `${s.name} // 决心草案 变轨面${it.params.inclination ?? 10}度 // 速度增量${(dv / C.CELL).toFixed(2)}格 // 暴露高`, "INTENT");
    }

    else if (it.task === "EVADE") {
      const agg = it.params.aggression ?? 0.5;
      const dv = (0.4 + agg * 0.8) * C.CELL;
      const h = V.hat(V.cross(s.r, s.v));
      const dir = s.side === "BLU" ? h : V.scale(h, -1); // 任意约定，制造 miss distance
      const v1 = V.add(s.v, V.scale(dir, dv));
      plan = { dv, v1, tof: 0, burnT: t0 + 5, tArrive: t0 + 5, match: false, arrRel: 0 };
      this.tg(s.side, `${s.name} // QUOTE EVADE // DV ${(dv / C.CELL).toFixed(2)} GRID`,
        `${s.name} // 决心草案 规避机动 // 速度增量${(dv / C.CELL).toFixed(2)}格`, "INTENT");
    }

    else if (it.task === "HOLD") {
      const rn = V.norm(s.r);
      const vc = Math.sqrt(C.MU / rn);
      const tang = V.hat(V.cross(V.cross(s.r, s.v), s.r));
      let tg2 = tang;
      if (V.dot(tg2, s.v) < 0) tg2 = V.scale(tg2, -1);
      const v1 = V.scale(tg2, vc);
      const dv = V.norm(V.sub(v1, s.v));
      if (dv > s.fuel * 0.98) { this.intentFail(s, "NO FUEL", "推进剂不足"); return; }
      plan = { dv, v1, tof: 0, burnT: t0 + 5, tArrive: t0 + 5, match: false, arrRel: 0 };
      this.tg(s.side, `${s.name} // QUOTE HOLD // CIRCULARIZE DV ${(dv / C.CELL).toFixed(2)} GRID`,
        `${s.name} // 决心草案 驻守 // 圆化速度增量${(dv / C.CELL).toFixed(2)}格`, "INTENT");
    }

    else if (it.task === "SHADOW") {
      // 伴飞监视：对目标做短程微型交会，把相对漂移压回阈值内（规则 §4）
      const trk = this.trackOf(s.side, it.targetId);
      if (!trk) { this.intentFail(s, "NO TRACK", "无航迹"); return; }
      const cRaw = this.sides[s.side].contacts.get(it.targetId);
      if (cRaw && cRaw.burning) { it.lastSolve = this.t; return; } // 等目标熄火
      // 规则 §4：伴飞 tof 随距离伸缩，越远的修正允许越长的飞行时间（省钱）
      const dNow = V.norm(V.sub(trk.r, s.r));
      const tof = Math.min(150, Math.max(20, dNow * 90));
      const dep = keplerProp(s.r, s.v, C.MU, 5);
      const tgt = keplerProp(trk.r, trk.v, C.MU, 5 + tof);
      const sol = lambert(C.MU, dep.r, tgt.r, tof);
      if (!sol) { this.intentFail(s, "NO SOLUTION", "无解"); return; }
      const eT = V.dot(sol.v1, sol.v1) / 2 - C.MU / V.norm(dep.r);
      if (eT >= 0) { this.intentFail(s, "UNBOUND SOLUTION", "解不收敛"); return; }
      const dv1 = V.norm(V.sub(sol.v1, dep.v));
      const dv2 = V.norm(V.sub(sol.v2, tgt.v));
      if (dv1 + dv2 < 0.02 * C.CELL) { it.stage = "MONITOR"; return; } // 已在位，免修正
      if (dv1 + dv2 > s.fuel * 0.85) {
        this.intentFail(s, `FUEL RESERVE // NEED ${((dv1 + dv2) / C.CELL).toFixed(2)} GRID`,
          `伴飞解超出燃料安全线 // 需${((dv1 + dv2) / C.CELL).toFixed(2)}格`); return;
      }
      plan = { dv: dv1 + dv2, dv1, dv2, v1: sol.v1, tof, burnT: t0 + 5, tArrive: t0 + 5 + tof, match: true, arrRel: dv2 };
      this.tg(s.side, `${s.name} // SHADOW TRIM // DV ${(plan.dv / C.CELL).toFixed(2)} GRID`,
        `${s.name} // 伴飞修正 // 速度增量${(plan.dv / C.CELL).toFixed(2)}格`, "INTENT");
    }

    else if (it.task === "DRIFT") {
      s.intent = null;
      this.tg(s.side, `${s.name} // DRIFT // ALL INTENTS CANCELLED`, `${s.name} // 转入静默漂移，撤销全部意图`, "INTENT");
      return;
    }

    if (plan) { it.plan = plan; it.stage = "WAIT_BURN"; }
  }

  intentFail(s, en, zh) {
    this.tg(s.side, `${s.name} // INTENT FAILED // ${en}`, `${s.name} // 意图失败 // ${zh}`, "INTENT");
    s.intent = null;
  }

  processIntents(dt) {
    for (const s of this.ships) {
      const it = s.intent;
      if (!it) continue;
      if (!this.canManeuver(s)) { this.tg(s.side, `${s.name} // INTENT ABORTED // PROP/FUEL`, `${s.name} // 意图中止 // 推进不可用`); s.intent = null; continue; }

      // 目标重新点火 → 解作废重算（机动响应博弈）
      if ((it.task === "INTERCEPT" || it.task === "RENDEZVOUS") && it.stage !== "SOLVE") {
        const c = this.sides[s.side].contacts.get(it.targetId);
        if (c && c.burnEventAt > it.lastSolve && this.t - it.lastSolve > 10 && it.solves < 6) {
          this.tg(s.side, `${s.name} // SOLUTION STALE // TARGET MANEUVERED // RECOMPUTING`,
            `${s.name} // 目标机动，原解作废，重新解算`, "INTENT");
          it.stage = "SOLVE";
        } else if (c && c.conf < 0.1 && it.stage === "COAST") {
          this.tg(s.side, `${s.name} // TARGET LOST // INTENT HOLDING LAST SOLUTION`,
            `${s.name} // 目标丢失，保持原解`, "INTEL");
        }
      }

      if (it.stage === "SOLVE") this.solveIntent(s);
      else if (it.stage === "WAIT_BURN" && this.t >= it.plan.burnT) {
        // 脉冲式点火：状态瞬时更新，信号暴露窗口另计（规则 §4）
        const dvVec = V.sub(it.plan.v1, s.v);
        const dv = V.norm(dvVec);
        if (dv > s.fuel) { this.intentFail(s, "FUEL SHORT AT BURN", "点火时推进剂不足"); continue; }
        this.startBurn(s, dvVec);
        if (it.plan.match) it.stage = "COAST";
        else this.intentDone(s);
      } else if (it.stage === "COAST" && this.t >= it.plan.tArrive - 0.5) {
        // 抵达匹配点火
        const vDes = this._arrivalVDes(s, it);
        if (!vDes) { this.intentDone(s); continue; }
        const dvVec = V.sub(vDes, s.v);
        const dv = V.norm(dvVec);
        if (dv > s.fuel + 1e-9) {
          this.tg(s.side, `${s.name} // ARRIVAL MATCH SHORT ${(dv / C.CELL).toFixed(2)} GRID // PARTIAL`,
            `${s.name} // 抵达匹配推进剂不足，差额${(dv / C.CELL).toFixed(2)}格，部分匹配`, "INTENT");
        }
        if (dv > 0.001) this.startBurn(s, dvVec);
        if (it.task === "SHADOW") {
          it.stage = "MONITOR";
          this.tg(s.side, `${s.name} // ON STATION // SHADOWING`, `${s.name} // 已进入伴飞监视`, "INTENT");
        } else this.intentDone(s);
      } else if (it.stage === "MONITOR" && it.task === "SHADOW") {
        // 伴飞监视环：漂移超阈且航迹可信 → 重新解算修正
        const trk = this.trackOf(s.side, it.targetId);
        if (!trk) {
          this.tg(s.side, `${s.name} // SHADOW LOST // TRACK GONE`, `${s.name} // 伴飞目标航迹丢失，监视终止`, "INTENT");
          s.intent = null; continue;
        }
        const standoff = it.params.standoff ?? 0.06;
        const dEst = V.norm(V.sub(trk.r, s.r));
        const rvEst = V.norm(V.sub(trk.v, s.v));
        if ((dEst > standoff || rvEst > 0.004) && trk.conf >= 0.4 && this.t - it.lastSolve > 15) {
          it.stage = "SOLVE";
        }
      }
    }
  }

  // 抵达段期望速度（用于估算与闭环制导）
  _arrivalVDes(s, it) {
    if (it.task === "ORBIT") {
      const rn = V.norm(s.r);
      const vc = Math.sqrt(C.MU / rn);
      let tang = V.hat(V.cross(V.cross(s.r, s.v), s.r));
      if (V.dot(tang, s.v) < 0) tang = V.scale(tang, -1);
      return V.scale(tang, vc);
    }
    const trk = this.trackOf(s.side, it.targetId);
    if (!trk) return null;
    return keplerProp(trk.r, trk.v, C.MU, 0).v;
  }

  intentDone(s) {
    this.tg(s.side, `${s.name} // INTENT COMPLETE`, `${s.name} // 意图完成`, "INTENT");
    s.intent = null;
  }

  // ══════════ 点火（脉冲式，规则 §4）══════════
  // 状态瞬时更新；信号暴露窗口 sigWindow = dv/aMax 持续可被全星系侦测
  startBurn(s, dvVec) {
    const dv = V.norm(dvVec);
    const applied = Math.min(dv, s.fuel);
    const vec = dv > 1e-12 ? V.scale(dvVec, applied / dv) : [0, 0, 0];
    s.v = V.add(s.v, vec);
    s.fuel = Math.max(0, s.fuel - applied);
    s.seg = { r0: [...s.r], v0: [...s.v], t0: this.t };
    s.burnSig = this.t + Math.max(2, applied / C.A_MAX); // 暴露窗口（秒）
    this.tgAll(
      `TRK // BURN DETECTED // ${s.side === "BLU" ? s.name : "HOSTILE"} // DV EST ${(applied / C.CELL).toFixed(2)} GRID // SIG ${Math.round(s.burnSig - this.t)}s`,
      `侦获${s.side === "RED" ? s.name : "敌"}发动机点火 // 估算速度增量${(applied / C.CELL).toFixed(2)}格 // 信号窗口${Math.round(s.burnSig - this.t)}秒`,
      "SENSOR");
    if (s.fuel <= 0) this.tg(s.side, `${s.name} // TANKS DRY // EMERGENCY RESERVE ONLY`, `${s.name} // 推进剂耗尽，仅存姿态控制余量`, "PROP");
    for (const side of ["BLU", "RED"]) {
      if (side === s.side) continue;
      const c = this.sides[side].contacts.get(s.id);
      if (c) { c.r = [...s.r]; c.v = [...s.v]; c.t = this.t; c.conf = 1; c.ghost = false; c.burnEventAt = this.t; c.burning = true; c._ghostLogged = false; }
      else this.newContact(side, s, true);
    }
  }

  newContact(side, s, byBurn = false) {
    const label = side === "BLU" ? `TRK-${++trackCounter.BLU}` : `${++trackCounter.RED}号航迹`;
    this.sides[side].contacts.set(s.id, {
      id: s.id, label, r: [...s.r], v: [...s.v], t: this.t,
      conf: 1, ghost: false, burnEventAt: byBurn ? this.t : 0, clsGuess: s.cls, burning: byBurn,
    });
    this.tg(side, `NEW CONTACT // ${label} // CLASS ${s.cls} // ${byBurn ? "ACTIVE" : "PASSIVE"}`,
      `发现新接触 // ${label} // 判型${s.cls} // ${byBurn ? "主动辐射" : "被动侦获"}`, "SENSOR");
    this.setPhase("CONTACT", "FIRST TRACK", "首次接触");
  }

  // ══════════ 探测（规则 §5）═══
  updateDetection() {
    for (const side of ["BLU", "RED"]) {
      const enemySide = side === "BLU" ? "RED" : "BLU";
      const myAssets = this.ships.filter((s) => s.side === side && !s.dead);
      for (const h of this.ships.filter((s) => s.side === enemySide)) {
        const key = h.id;
        let c = this.sides[side].contacts.get(key);
        if (h.dead && c) { // 死亡目标转为固定航迹，不再更新
          continue;
        }
        if (h.burnSig > this.t) {
          // 信号暴露窗口内持续可见
          if (!c) this.newContact(side, h, true);
          else { c.r = [...h.r]; c.v = [...h.v]; c.t = this.t; c.conf = 1; c.ghost = false; c.burnEventAt = this.t; c.burning = true; }
          continue;
        }
        // 冷目标：被动传感器距离判定（带回滞：R 内捕获，1.15R 外才丢失）
        const sensR = (a) => (a.station ? C.SENSOR_STA : C.SENSOR_SHIP) * (a.systems.SENS > 0 ? (a.systems.SENS < a.sysMax * 0.5 ? 0.6 : 1) : 0.25);
        const minD = myAssets.length
          ? Math.min(...myAssets.map((a) => V.norm(V.sub(a.r, h.r))))
          : Infinity;
        const rCap = Math.max(...myAssets.map(sensR), 0);
        const seen = c ? minD <= rCap * 1.15 : minD <= rCap;
        if (seen) {
          if (!c) this.newContact(side, h, false);
          else { c.r = [...h.r]; c.v = [...h.v]; c.t = this.t; c.conf = 1; c.ghost = false; c.burning = false; c._ghostLogged = false; }
        } else if (c && !c.ghost) {
          c.ghost = true; c.burning = false;
          if (!c._ghostLogged) {
            c._ghostLogged = true;
            this.tg(side, `${c.label} // COLD // TRACK EXTRAPOLATING`, `${c.label} // 目标熄火，航迹转入外推`, "SENSOR");
          }
        }
      }
    }
    // 置信度衰减与丢失
    for (const side of ["BLU", "RED"]) {
      for (const [id, c] of this.sides[side].contacts) {
        if (c.ghost) {
          const age = this.t - c.t;
          c.conf = 1 / (1 + age / C.CONF_DECAY_T);
          if (c.conf < C.CONF_LOST) {
            this.sides[side].contacts.delete(id);
            this.tg(side, `${c.label} // TRACK LOST`, `${c.label} // 航迹丢失`, "SENSOR");
          }
        }
      }
    }
  }

  // ══════════ 交战与毁伤（规则 §6）══════════
  processCombat(dt) {
    for (const s of this.ships) {
      if (s.dead || s.systems.WEPN <= 0 || s.ammo <= 0) continue;
      const roe = this.sides[s.side].roe;
      if (roe.weapons === "HOLD") continue;
      // 选目标：最近的满足置信度航迹
      let best = null, bestEst = null;
      for (const [id, c] of this.sides[s.side].contacts) {
        if (c.conf < C.CONF_FIRE) continue;
        const est = keplerProp(c.r, c.v, C.MU, this.t - c.t);
        const dEst = V.norm(V.sub(est.r, s.r));
        const range = s.station ? C.STA_RANGE : C.W_RANGE;
        if (dEst <= range && (!best || dEst < bestEst)) { best = this.ship(id); bestEst = dEst; }
      }
      if (!best || best.dead) { s.firingTarget = null; continue; }
      // 真值判定：打幽灵可能打空
      const range = s.station ? C.STA_RANGE : C.W_RANGE;
      const dTrue = V.norm(V.sub(best.r, s.r));
      if (dTrue > range) { s.firingTarget = null; continue; }
      // ROE TIGHT：只对开过火的目标还击（或 30s 内有过开火记录）
      if (roe.weapons === "TIGHT" && this.t - best.lastFiredAt > 30 && !s.station) { continue; }
      // 相对速度决定毁伤效率（掠过 vs 缠斗）
      const relV = V.norm(V.sub(best.v, s.v));
      const f = Math.min(1, Math.max(0, 1.4 - relV / C.V_REF));
      if (f <= 0.05) continue;
      const dmg = (s.station ? C.STA_DPS : C.W_DPS) * f * dt;
      const cost = dmg * C.AMMO_PER_DMG;
      if (!s.station) { if (s.ammo < cost) continue; s.ammo -= cost; }
      s.lastFiredAt = this.t;
      this.setPhase("ENGAGED", "WEAPONS FREE IN EFFECT", "交战开始");
      if (s.firingTarget !== best.id) {
        s.firingTarget = best.id;
        // 规则 §6：一次接战聚焦单一系统（瞄准点），直到目标脱离/被毁
        const roll = this.rng();
        s.focusSys = roll < 0.3 ? "PROP" : roll < 0.5 ? "SENS" : roll < 0.8 ? "WEPN" : "CIC";
        const c = this.sides[s.side].contacts.get(best.id);
        this.tg(s.side, `${s.name} // WEAPONS ON ${c ? c.label : best.name} // REL ${(relV / C.V_REF).toFixed(2)}`,
          `${s.name} // 对${c ? c.label : best.name}开火 // 相对速度${(relV / C.V_REF).toFixed(2)}`, "WEAPONS");
        // 被打的一方感知到攻击（中弹即暴露攻击者航迹刷新）
        this.tg(best.side, `${best.name} // UNDER FIRE // ${s.station ? "STATION" : "HOSTILE FIRE"}`,
          `${best.name} // 遭敌火力打击`, "WEAPONS");
        const cc = this.sides[best.side].contacts.get(s.id);
        if (cc) { cc.r = [...s.r]; cc.v = [...s.v]; cc.t = this.t; cc.conf = 1; cc.ghost = false; }
      }
      this.applyDamage(best, dmg, s);
    }
  }

  applyDamage(t, dmg, src) {
    // 毁伤聚焦：攻击方在接战开始时选定的系统（规则 §6）
    const sys = (src && src.focusSys) || "PROP";
    const before = t.systems[sys];
    t.systems[sys] = Math.max(0, before - dmg);
    const half = t.sysMax * 0.5;
    if (before > half && t.systems[sys] <= half)
      this.tg(t.side, `${t.name} // DC REPORT // ${sys} DEGRADED`, `${t.name} // 损管报告 // ${sys}系统效能减半`, "DAMAGE");
    if (before > 0 && t.systems[sys] <= 0) {
      this.tg(t.side, `${t.name} // DC REPORT // ${sys} DESTROYED`, `${t.name} // 损管报告 // ${sys}系统被摧毁`, "DAMAGE");
      if (sys === "PROP" && t.intent) { t.intent = null; this.tg(t.side, `${t.name} // ADRIFT`, `${t.name} // 丧失机动能力，转入漂流`, "DAMAGE"); }
      if (sys === "CIC") {
        t.dead = true; t.intent = null; t.burnSig = -1;
        this.tgAll(`${t.name} // CIC DESTROYED // HULK ON ORBIT`, `${t.name} // 指挥中枢被摧毁 // 船体废弃`, "DAMAGE");
      }
    }
    if (!t.station && t.ammo < 25 && !t._ammoWarned) {
      t._ammoWarned = true;
      this.tg(t.side, `${t.name} // AMMO LOW`, `${t.name} // 弹药告罄在即`, "WEAPONS");
    }
  }

  // ══════════ 推进一个逻辑步 ══════════
  step(dt = C.DT) {
    this.t += dt;
    // 运动：纯圆锥曲线解析外推（点火为脉冲，见 startBurn）
    for (const s of this.ships) {
      const p = keplerProp(s.seg.r0, s.seg.v0, C.MU, this.t - s.seg.t0);
      s.r = p.r; s.v = p.v;
    }
    this.processIntents(dt);
    this.updateDetection();
    this.processCombat(dt);
  }

  // ══════════ 终端全量转储（规则 §8：终端内可获得一切信息）══════════
  snapshot(verbose = true) {
    const out = [];
    out.push(`\n${"═".repeat(78)}\nFULL STATE DUMP ${fmtT(this.t)}\n${"═".repeat(78)}`);
    for (const s of this.ships) {
      const el = elements(s.r, s.v, C.MU);
      const cellsBar = "▮".repeat(Math.round(this.cells(s))) + "▯".repeat(Math.max(0, C.FUEL_CELLS - Math.round(this.cells(s))));
      const sysStr = Object.entries(s.systems).map(([k, v]) => `${k} ${Math.round(v)}`).join(" / ");
      out.push(
        `${s.name} [${s.cls}] ${s.side}${s.dead ? " ☠DEAD" : ""}${s.burnSig > this.t ? " 🔥SIG" : ""}`,
        `\n  r=${V.norm(s.r).toFixed(3)}DU  a=${el.a.toFixed(3)}  e=${el.e.toFixed(3)}  inc=${el.inc.toFixed(1)}°  T=${isFinite(el.period) ? el.period.toFixed(0) + "s" : "ESC"}`,
        `\n  fuel ${cellsBar} ${this.cells(s).toFixed(2)}格  ammo ${s.station ? "∞" : Math.round(s.ammo)}  sys: ${sysStr}`,
        `\n  intent: ${s.intent ? `${s.intent.task}${s.intent.targetId ? "→" + s.intent.targetId : ""} [${s.intent.stage}]` : "—"}`
      );
    }
    for (const side of ["BLU", "RED"]) {
      out.push(`\n── ${side} CONTACT PICTURE (ROE: ${this.sides[side].roe.weapons}) ──`);
      const cs = [...this.sides[side].contacts.values()];
      if (!cs.length) out.push("  (no contacts)");
      for (const c of cs) {
        const age = this.t - c.t;
        const p = keplerProp(c.r, c.v, C.MU, age);
        const el = elements(p.r, p.v, C.MU);
        out.push(`  ${c.label} [${c.clsGuess}] conf=${c.conf.toFixed(2)} ${c.ghost ? `GHOST age=${age.toFixed(0)}s` : "FRESH"}  a=${el.a.toFixed(2)} e=${el.e.toFixed(2)} inc=${el.inc.toFixed(1)}°`);
      }
    }
    //  pairwise 距离/相对速度矩阵（调试与毁伤判定用）
    out.push(`\n── PAIRWISE (真值，仅调试终端可见) ──`);
    for (let i = 0; i < this.ships.length; i++)
      for (let j = i + 1; j < this.ships.length; j++) {
        const a = this.ships[i], b = this.ships[j];
        const d = V.norm(V.sub(a.r, b.r));
        const rv = V.norm(V.sub(a.v, b.v));
        out.push(`  ${a.name} ↔ ${b.name}: d=${d.toFixed(3)}DU  relV=${(rv / C.V_REF).toFixed(2)}`);
      }
    const txt = out.join("\n");
    console.log(txt);
    return txt;
  }

  transcript() {
    const all = [...this.sides.BLU.log.map((l) => ({ ...l, side: "BLU" })),
                 ...this.sides.RED.log.map((l) => ({ ...l, side: "RED" }))];
    all.sort((a, b) => a.t - b.t);
    return all.map((l) => `[${l.side}] ${l.line}`).join("\n");
  }

  // 终局状态哈希：回放校验用（规则 §3 确定性契约）
  stateHash() {
    const snap = this.ships.map((s) => ({
      id: s.id,
      r: s.r.map((x) => +x.toFixed(6)),
      v: s.v.map((x) => +x.toFixed(6)),
      fuel: +s.fuel.toFixed(6),
      sys: Object.fromEntries(Object.entries(s.systems).map(([k, v]) => [k, +v.toFixed(3)])),
      dead: s.dead,
    }));
    return createHash("sha256").update(JSON.stringify(snap)).digest("hex").slice(0, 16);
  }
}
