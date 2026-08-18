// graybox/sim.js — 灰盒模拟核心 v0.0.2
// 全部规则记录在 doc/development/rules_v0.0.2.md，改这里必须改文档。
// v0.0.1 代码冻结于 graybox/archive/v0.0.1/（旧战斗记录用归档版回放）。
import { V, keplerProp, lambert, elements, fmtT } from "./physics.js";
import { WEAPONS, SHIP_CLASSES, DEFAULT_PROFILES, HIT_WEIGHTS } from "./data.js";
import { createHash } from "node:crypto";

// ── 全局常数（规则 §1/§2）──
export const C = {
  MU: 0.01,
  CELL: 0.05,
  A_MAX: 0.004,
  V_REF: Math.sqrt(0.01 / 1.35),
  CONF_DECAY_T: 90,
  CONF_FIRE: 0.35,
  CONF_LOST: 0.05,
  DT: 0.5,
  PLANET_R: 1.0,
  SUN_DIR: [1, 0, 0],
  HEAT_BASELINE: 0.3,
  HEAT_BURN: 10, // 点火窗口内每秒
  HEAT_PING: 15,
  COOL_RETRACTED: 0.8,
  PING_COOLDOWN: 300,
  CIC_REFORM: 240,
  AUX_CIC: 50,
  PD_BASE_P: 0.3, // 近防每秒基础拦截概率
  SHIP_HIT_R: 0.004, // 舰船命中半径
  MSL_HIT_R: 0.002, // 制导武器接触半径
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
export function resetTrackCounter() { trackCounter = { BLU: 1100, RED: 900 }; }

// ── 几何：行星遮蔽 / 阴影（规则 §5）──
function segOccluded(a, b) {
  // 线段 a→b 是否穿过行星球体（r=PLANET_R，中心原点）
  const ab = V.sub(b, a);
  const len2 = V.dot(ab, ab);
  if (len2 < 1e-12) return V.norm(a) < C.PLANET_R;
  let t = -V.dot(a, ab) / len2;
  t = Math.max(0, Math.min(1, t));
  const closest = V.add(a, V.scale(ab, t));
  return V.norm(closest) < C.PLANET_R;
}
function inShadow(r) {
  // 行星背后沿 −SUN_DIR 的圆柱阴影
  const proj = V.dot(r, C.SUN_DIR);
  if (proj >= 0) return false;
  const perp = V.sub(r, V.scale(C.SUN_DIR, proj));
  return V.norm(perp) < C.PLANET_R;
}

export class World {
  constructor(seed = 1) {
    this.version = "0.0.3";
    this.t = 0;
    this.ships = [];
    this.missiles = []; // 制导武器实体
    this.projectiles = []; // 动能弹丸事件
    this.activeBeams = []; // 每步重建的光束/曳光指示（回放美术用，规则 §15）
    this.mslCounter = 0;
    this.rng = mulberry32(seed);
    this.phase = "DEPLOY";
    this.phaseHistory = [{ t: 0, phase: "DEPLOY" }];
    this.result = null;
    this.sides = {
      BLU: { roe: { weapons: "TIGHT", aim: "AUTO" }, contacts: new Map(), bearings: [], log: [] },
      RED: { roe: { weapons: "TIGHT", aim: "AUTO" }, contacts: new Map(), bearings: [], log: [] },
    };
  }

  setPhase(p, en, zh) {
    if (this.phase === p) return;
    const order = ["DEPLOY", "CONTACT", "ENGAGED", "RESOLVED"];
    if (order.indexOf(p) <= order.indexOf(this.phase)) return;
    this.phase = p;
    this.phaseHistory.push({ t: this.t, phase: p });
    this.tgAll(`PHASE → ${p}${en ? " // " + en : ""}`, `阶段转换 → ${p}${zh ? " // " + zh : ""}`, "FSM");
  }

  addShip({ id, name, side, clsKey, r, v, magazine }) {
    const cc = SHIP_CLASSES[clsKey];
    if (!cc) throw new Error(`未知舰船级别 ${clsKey}`);
    const s = {
      id, name, side, clsKey, cls: cc.cls, clsName: cc.clsName, station: cc.station,
      seg: { r0: [...r], v0: [...v], t0: 0 },
      r: [...r], v: [...v],
      fuel: cc.fuelCells * C.CELL, fuelMax: cc.fuelCells * C.CELL,
      systems: { STRUCT: cc.sysMax, TANK: cc.sysMax, RADI: cc.sysMax, SENS: cc.sysMax, WEPN: cc.sysMax, PROP: cc.sysMax, CIC: cc.sysMax },
      sysMax: cc.sysMax,
      // 热管理（规则 §4）
      heat: 20, heatCap: cc.heatCap, coolDeployed: cc.coolDeployed,
      radDeployed: cc.station, // 站常年全开
      emergencyCoolUntil: -1, laserLockoutUntil: -1,
      // CIC 与指挥链（规则 §6）
      auxCic: false, cicReformUntil: -1,
      // 火控（规则 §7）
      channelsBase: cc.channels,
      mounts: cc.mounts.map((m) => ({
        key: m.w, def: WEAPONS[m.w], ammo: m.ammo ?? null,
        cooldown: 0, targetId: null, profile: structuredClone(DEFAULT_PROFILES[m.w]),
      })),
      magazine: { ...(cc.magazine || {}), ...(magazine || {}) },
      launcherQueues: [], // 波纹齐射队列 {key,targetId,count,nextAt}
      launchCooldowns: {}, // 齐射冷却 `${key}:${targetId}` → 冷却截止时刻
      // 探测参数（规则 §2/§5）
      irBase: cc.irBase, optical: cc.optical, pingR: cc.pingR,
      pingReadyAt: 0,
      intent: null, intentQueue: [],
      burnSig: -1, dead: false,
      lastFiredAt: -999, firingTarget: null,
      doctrine: { evade: "AUTO", thermal: "ASK", intel: "ASK", resupply: "ASK", pursuit: "DENY" },
      evadeCooldownUntil: -1,
      // 舰长 AI / 战斗计划（规则 §13）
      lastAttackedAt: -999,
      plan: null, planRoe: null, proposal: null,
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

  wname(mount, side) { return mount.def.names[side] || mount.def.names.BLU; }

  // ── 状态查询 ──
  stateAt(s, t) { return keplerProp(s.seg.r0, s.seg.v0, C.MU, t - s.seg.t0); }
  cells(s) { return s.fuel / C.CELL; }
  canManeuver(s) { return !s.dead && s.systems.PROP > 0 && s.fuel > 1e-6; }
  cicReforming(s) { return s.cicReformUntil > this.t; }
  channels(s) {
    if (this.cicReforming(s)) return 0;
    const datalinkTax = this.missiles.filter((m) => !m.dead && m.parentId === s.id && m.def.datalink).length;
    return Math.max(0, Math.round(s.channelsBase * (s.systems.CIC / s.sysMax)) - datalinkTax);
  }
  // 目标冷态判定（隐身反制导，规则 §3.2）
  isCold(s) { return s.heat < 0.3 * s.heatCap && !s.radDeployed && s.burnSig < this.t; }
  // 实际被探测半径（规则 §5 被动红外公式）
  sigRadius(s) {
    return s.irBase * (1 + 1.5 * (s.heat / s.heatCap)) * (s.radDeployed ? 2.0 : 1.0);
  }

  // ══════════ 意图层 ══════════
  issueIntent(s, intent) {
    if (!this.canManeuver(s)) {
      this.tg(s.side, `${s.name} // INTENT REJECTED // NO PROP/FUEL`,
        `${s.name} // 意图驳回 // 推进不可用或推进剂耗尽`);
      return null;
    }
    if (this.cicReforming(s)) {
      this.tg(s.side, `${s.name} // INTENT REJECTED // CIC REFORMING`,
        `${s.name} // 意图驳回 // 指挥链重构中`);
      return null;
    }
    s.intent = { ...intent, stage: "SOLVE", plan: null, solves: 0, lastSolve: -999 };
    return s.intent;
  }

  trackOf(side, targetId) {
    const c = this.sides[side].contacts.get(targetId);
    if (!c || c.type === "BEARING") return null;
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
      const cRaw = this.sides[s.side].contacts.get(it.targetId);
      if (cRaw && cRaw.burning) {
        if (!it._waitLogged) {
          it._waitLogged = true;
          this.tg(s.side, `${s.name} // SOLUTION PENDING // TARGET BURN IN PROGRESS`,
            `${s.name} // 暂缓解算 // 目标正在机动，待其熄火`, "INTENT");
        }
        it.lastSolve = this.t;
        return;
      }
      it._waitLogged = false;
      const dep = keplerProp(s.r, s.v, C.MU, 5);
      let best = null;
      for (let i = 0; i < 48; i++) {
        const tof = 25 + (i / 47) ** 1.3 * 680;
        const tgt = keplerProp(trk.r, trk.v, C.MU, 5 + tof);
        const sol = lambert(C.MU, dep.r, tgt.r, tof);
        if (!sol) continue;
        if (!this.transferLegal(dep.r, sol.v1)) continue; // v0.0.3 §1：不逃逸/不撞地/不甩出战场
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
          if (!this.transferLegal(depO.r, sol.v1)) continue; // v0.0.3 §1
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
      const vNew = V.add(V.scale(tang, vmag * Math.cos(dInc)), V.scale(h, vmag * Math.sin(dInc)));
      if (!this.transferLegal(s.r, vNew)) { this.intentFail(s, "UNSAFE TRAJECTORY", "变轨面后轨道不安全"); return; } // v0.0.3 §1
      plan = { dv, v1: vNew, tof: 0, burnT: t0 + 5, tArrive: t0 + 5, match: false, arrRel: 0 };
      this.tg(s.side,
        `${s.name} // QUOTE PLANE CHANGE ${(it.params.inclination ?? 10)}° // DV ${(dv / C.CELL).toFixed(2)} GRID // EXP HIGH`,
        `${s.name} // 决心草案 变轨面${it.params.inclination ?? 10}度 // 速度增量${(dv / C.CELL).toFixed(2)}格 // 暴露高`, "INTENT");
    }

    else if (it.task === "NODE") {
      // 手动机动节点（规则 §8）：dv = [前进, 法向, 径向]，params.at = 点火延迟秒数（默认 5）
      const [dp, dn, dr] = it.params.dv || [0, 0, 0];
      const frame = this.rswFrame(s.r, s.v);
      const dvVec = V.add(V.add(V.scale(frame.S, dp), V.scale(frame.W, dn)), V.scale(frame.R, dr));
      const dv = V.norm(dvVec);
      if (dv > s.fuel * 0.98) { this.intentFail(s, "NO FUEL", "推进剂不足"); return; }
      const delay = it.params.at ?? 5;
      const burnState = keplerProp(s.r, s.v, C.MU, delay);
      const v1Node = V.add(burnState.v, dvVec);
      if (!this.transferLegal(burnState.r, v1Node)) { this.intentFail(s, "UNSAFE TRAJECTORY // IMPACT/ESCAPE", "节点轨道不安全（撞地或逃逸）"); return; } // v0.0.3 §1
      plan = { dv, dvVec, v1: v1Node, tof: 0, burnT: t0 + delay, tArrive: t0 + delay, match: false, arrRel: 0, node: true };
      this.nodePreview(s, dvVec, delay);
    }

    else if (it.task === "EVADE") {
      const agg = it.params.aggression ?? 0.5;
      const dv0 = (0.4 + agg * 0.8) * C.CELL;
      const frame = this.rswFrame(s.r, s.v);
      // 智能规避（规则 §15）：±W/±S 及对角共 8 个候选方向逐一试算，
      // 拒绝逃逸轨道（energy≥0）与撞击轨道（近拱点 < 1.05 DU），dv 超预算自动缩减。
      // 候选顺序用播种 RNG 打乱（确定性不破），评分偏好近拱点余量与足额 dv。
      const dirs = [
        frame.W, V.scale(frame.W, -1), frame.S, V.scale(frame.S, -1),
        V.hat(V.add(frame.S, frame.W)), V.hat(V.sub(frame.S, frame.W)),
        V.hat(V.sub(frame.W, frame.S)), V.hat(V.scale(V.add(frame.S, frame.W), -1)),
      ];
      for (let i = dirs.length - 1; i > 0; i--) {
        const j = Math.floor(this.rng() * (i + 1));
        [dirs[i], dirs[j]] = [dirs[j], dirs[i]];
      }
      let best = null;
      // v0.0.3 §4.6 威胁感知：找最近一枚以本舰为目标的来袭弹，规避方向偏好背离它
      let threatDir = null, threatD = Infinity;
      for (const m of this.missiles) {
        if (m.dead || m.targetId !== s.id) continue;
        const d = V.norm(V.sub(m.r, s.r));
        if (d < threatD) { threatD = d; threatDir = V.hat(V.sub(m.r, s.r)); }
      }
      for (const dir of dirs) {
        for (const k of [1, 0.7, 0.45]) {
          const dv = dv0 * k;
          if (dv > s.fuel * 0.98 || dv < 0.05 * C.CELL) continue;
          const v1 = V.add(s.v, V.scale(dir, dv));
          if (!this.transferLegal(s.r, v1, { periMin: 1.05, apoMax: 15 })) continue; // v0.0.3 §1：规避要更大余量
          const el = elements(s.r, v1, C.MU);
          // v0.0.3 §4.6 轨道面纪律：面外（W 分量）规避代价高昂且会把舰甩成奇葩倾角
          // （祁连 173.7° 逆行的教训），重罚；迎着来袭弹方向扣分
          const score = (el.peri - 1.05) + (k === 1 ? 0.3 : 0)
            - Math.abs(V.dot(dir, frame.W)) * 0.6
            - (threatDir ? V.dot(dir, threatDir) * 0.5 : 0);
          if (!best || score > best.score) best = { dv, v1, score };
          break; // 该方向已取最大可行 dv
        }
      }
      if (!best) { this.intentFail(s, "NO SAFE EVADE VECTOR", "无安全规避方向"); return; }
      plan = { dv: best.dv, v1: best.v1, tof: 0, burnT: t0 + 5, tArrive: t0 + 5, match: false, arrRel: 0 };
      this.tg(s.side, `${s.name} // QUOTE EVADE // DV ${(best.dv / C.CELL).toFixed(2)} GRID // SAFE VECTOR`,
        `${s.name} // 决心草案 规避机动 // 速度增量${(best.dv / C.CELL).toFixed(2)}格 // 安全矢量`, "INTENT");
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
      const trk = this.trackOf(s.side, it.targetId);
      if (!trk) { this.intentFail(s, "NO TRACK", "无航迹"); return; }
      const cRaw = this.sides[s.side].contacts.get(it.targetId);
      if (cRaw && cRaw.burning) { it.lastSolve = this.t; return; }
      const dNow = V.norm(V.sub(trk.r, s.r));
      const tof = Math.min(150, Math.max(20, dNow * 90));
      const dep = keplerProp(s.r, s.v, C.MU, 5);
      const tgt = keplerProp(trk.r, trk.v, C.MU, 5 + tof);
      const sol = lambert(C.MU, dep.r, tgt.r, tof);
      if (!sol) { this.intentFail(s, "NO SOLUTION", "无解"); return; }
      if (!this.transferLegal(dep.r, sol.v1)) { this.intentFail(s, "UNSAFE SOLUTION", "解轨道不安全"); return; } // v0.0.3 §1
      const dv1 = V.norm(V.sub(sol.v1, dep.v));
      const dv2 = V.norm(V.sub(sol.v2, tgt.v));
      if (dv1 + dv2 < 0.02 * C.CELL) { it.stage = "MONITOR"; return; }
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

  // RSW 轨道坐标架：R 径向 / S 迹向(前进) / W 轨道面法向
  rswFrame(r, v) {
    const R = V.hat(r);
    const W = V.hat(V.cross(r, v));
    const S = V.hat(V.cross(W, R));
    return { R, S, W };
  }

  // 转移轨道合法性（规则 v0.0.3 §1.2）：不逃逸、不撞地；舰船另限远拱点不甩出战场。
  // 近拱点默认门槛 1.02 DU（表面 1.0 + 2% 余量，过严会杀死合法的俯冲拦截解）；
  // EVADE 调用方传 1.05（紧急机动要更大余量）。所有解算器与导弹制导统一走这里。
  transferLegal(r, v, { periMin = 1.02, apoMax = 15 } = {}) {
    const el = elements(r, v, C.MU);
    return el.energy < 0 && el.peri > periMin && (apoMax === null || el.apo < apoMax);
  }

  // NODE 预览面板（规则 §8：轨道画像/撞击检查/逐目标交会/升降交点/成本栏）
  nodePreview(s, dvVec, delay = 5) {
    const burn = keplerProp(s.r, s.v, C.MU, delay);
    const v1 = V.add(burn.v, dvVec);
    const el = elements(burn.r, v1, C.MU);
    const lines = [];
    lines.push(`${s.name} // NODE PREVIEW // DV ${(V.norm(dvVec) / C.CELL).toFixed(2)} GRID @T+${Math.round(delay)}s`);
    lines.push(`  ORBIT a=${el.a.toFixed(3)} e=${el.e.toFixed(3)} inc=${el.inc.toFixed(1)}° T=${isFinite(el.period) ? Math.round(el.period) + "s" : "ESC"} peri=${el.peri.toFixed(3)} apo=${el.apo.toFixed(3)}`);
    if (el.peri < C.PLANET_R) lines.push(`  ⚠ IMPACT WARNING // PERIAPSIS BELOW PLANET SURFACE`);
    if (el.energy >= 0) lines.push(`  ⚠ ESCAPE WARNING // TRAJECTORY UNBOUND`);
    else if (el.apo > 15) lines.push(`  ⚠ DEPARTURE WARNING // APOAPSIS BEYOND BATTLESPACE (15DU)`);
    // 逐目标交会 + 升降交点：粗采样新轨道一圈
    const period = isFinite(el.period) ? el.period : 1200;
    const N = 240, dtS = period / N;
    let states = [];
    for (let i = 0; i <= N; i++) states.push(keplerProp(burn.r, v1, C.MU, i * dtS));
    for (const [id, c] of this.sides[s.side].contacts) {
      if (c.type === "BEARING") continue;
      let best = { d: Infinity, t: 0 };
      for (let i = 0; i <= N; i++) {
        const tp = keplerProp(c.r, c.v, C.MU, (this.t + delay + i * dtS) - c.t);
        const d = V.norm(V.sub(tp.r, states[i].r));
        if (d < best.d) best = { d, t: i * dtS };
      }
      lines.push(`  ENCOUNTER ${c.label}: closest ${best.d.toFixed(3)}DU @node+${Math.round(best.t)}s${c.ghost ? ` (GHOST conf ${c.conf.toFixed(2)})` : ""}`);
    }
    for (let i = 1; i <= N; i++) {
      if (states[i - 1].r[2] <= 0 && states[i].r[2] > 0) lines.push(`  ASC NODE @node+${Math.round(i * dtS)}s r=${V.norm(states[i].r).toFixed(3)}DU`);
      if (states[i - 1].r[2] >= 0 && states[i].r[2] < 0) lines.push(`  DESC NODE @node+${Math.round(i * dtS)}s r=${V.norm(states[i].r).toFixed(3)}DU`);
    }
    lines.push(`  COST Δv ${(V.norm(dvVec) / C.CELL).toFixed(2)}格 // 暴露估算 ${V.norm(dvVec) > C.CELL ? "高" : V.norm(dvVec) > 0.4 * C.CELL ? "中" : "低"} // 热 +${Math.round((V.norm(dvVec) / C.A_MAX) * C.HEAT_BURN)}`);
    for (const l of lines) this.tg(s.side, l, l, "NODE");
  }

  intentFail(s, en, zh) {
    this.tg(s.side, `${s.name} // INTENT FAILED // ${en}`, `${s.name} // 意图失败 // ${zh}`, "INTENT");
    const failed = s.intent;
    s.intent = null;
    // v0.0.3 §4：失败不翻牌——先走计划 onFail 兜底，再无解则舰长自主战术
    if (s.dead || s.station) return;
    if (this.planOnFail(s, failed, en)) return;
    this.captainTactics(s, `AFTER ${en}`);
  }

  processIntents(dt) {
    for (const s of this.ships) {
      const it = s.intent;
      if (!it) continue;
      if (!this.canManeuver(s)) { this.tg(s.side, `${s.name} // INTENT ABORTED // PROP/FUEL`, `${s.name} // 意图中止 // 推进不可用`); s.intent = null; continue; }

      const staleCooldown = 10 * (s.auxCic ? 2 : 1); // 备用 CIC 解算冷却 ×2
      if ((it.task === "INTERCEPT" || it.task === "RENDEZVOUS") && it.stage !== "SOLVE" && !this.cicReforming(s)) {
        const c = this.sides[s.side].contacts.get(it.targetId);
        if (c && c.burnEventAt > it.lastSolve && this.t - it.lastSolve > staleCooldown && it.solves < 6) {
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
        const dvVec = it.plan.dvVec || V.sub(it.plan.v1, s.v);
        const dv = V.norm(dvVec);
        if (dv > s.fuel) { this.intentFail(s, "FUEL SHORT AT BURN", "点火时推进剂不足"); continue; }
        this.startBurn(s, dvVec);
        if (it.plan.match) it.stage = "COAST";
        else this.intentDone(s);
      } else if (it.stage === "COAST" && this.t >= it.plan.tArrive - 0.5) {
        const vDes = this._arrivalVDes(s, it);
        if (!vDes) { this.intentDone(s); continue; }
        const dvVec = V.sub(vDes, s.v);
        // v0.0.3 §1.2 扩展：抵达匹配点火同样过合法性——幽灵航迹的估值速度可能是
        // 垃圾轨道（terra 局双舰匹配幽灵双曲线速度直接坠毁的教训），不安全就不点。
        if (!this.transferLegal(s.r, V.add(s.v, dvVec))) {
          this.tg(s.side, `${s.name} // ARRIVAL MATCH ABORTED // UNSAFE SOLUTION`,
            `${s.name} // 抵达匹配中止 // 解轨道不安全（航迹质量差），保持惯性飞行`, "INTENT");
          if (it.task === "SHADOW") it.stage = "MONITOR";
          else if ((it._abortRetries = (it._abortRetries ?? 0) + 1) <= 3) {
            // 从当前状态重新解算拦截（v0.0.3 §4.1 RETRY 精神的先落地一步）
            this.tg(s.side, `${s.name} // RE-ATTACK FROM PRESENT STATE // RETRY ${it._abortRetries}/3`,
              `${s.name} // 自当前位置重新解算攻击 // 重试${it._abortRetries}/3`, "INTENT");
            it.stage = "SOLVE";
          } else this.intentDone(s);
          continue;
        }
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
        const trk = this.trackOf(s.side, it.targetId);
        if (!trk) {
          this.tg(s.side, `${s.name} // SHADOW LOST // TRACK GONE`, `${s.name} // 伴飞目标航迹丢失，监视终止`, "INTENT");
          s.intent = null; continue;
        }
        const standoff = it.params.standoff ?? 0.06;
        const dEst = V.norm(V.sub(trk.r, s.r));
        const rvEst = V.norm(V.sub(trk.v, s.v));
        if ((dEst > standoff || rvEst > 0.004) && trk.conf >= 0.4 && this.t - it.lastSolve > 15 * (s.auxCic ? 2 : 1)) {
          it.stage = "SOLVE";
        }
      }
    }
  }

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
    // 航迹估值本身不可信（非束缚轨道）时不提供抵达速度（v0.0.3 §1.2）
    if (elements(trk.r, trk.v, C.MU).energy >= 0) return null;
    return keplerProp(trk.r, trk.v, C.MU, 0).v;
  }

  intentDone(s) {
    this.tg(s.side, `${s.name} // INTENT COMPLETE`, `${s.name} // 意图完成`, "INTENT");
    s.intent = null;
    // THEN 意图链（规则 §8）：前个 DONE 激活后个
    if (s.intentQueue.length) {
      const nxt = s.intentQueue.shift();
      this.tg(s.side, `${s.name} // CHAIN → ${nxt.task}`, `${s.name} // 意图链接续 → ${nxt.task}`, "INTENT");
      this.issueIntent(s, nxt);
    }
  }

  // ══════════ 点火（脉冲式，规则 §4）══════════
  startBurn(s, dvVec) {
    const dv = V.norm(dvVec);
    const applied = Math.min(dv, s.fuel);
    const vec = dv > 1e-12 ? V.scale(dvVec, applied / dv) : [0, 0, 0];
    s.v = V.add(s.v, vec);
    s.fuel = Math.max(0, s.fuel - applied);
    s.seg = { r0: [...s.r], v0: [...s.v], t0: this.t };
    s.burnSig = this.t + Math.max(2, applied / C.A_MAX);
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

  newContact(side, obj, byBurn = false, type = "SHIP") {
    const label = type === "ORDNANCE"
      ? (side === "BLU" ? `MSL-${++trackCounter.BLU}` : `${++trackCounter.RED}号弹`)
      : (side === "BLU" ? `TRK-${++trackCounter.BLU}` : `${++trackCounter.RED}号航迹`);
    this.sides[side].contacts.set(obj.id, {
      id: obj.id, label, type, r: [...obj.r], v: [...obj.v], t: this.t,
      conf: 1, ghost: false, burnEventAt: byBurn ? this.t : 0, clsGuess: obj.cls || "MSL", burning: byBurn,
    });
    this.tg(side, `NEW CONTACT // ${label} // ${type} // ${byBurn ? "ACTIVE" : "PASSIVE"}`,
      `发现新接触 // ${label} // ${type === "ORDNANCE" ? "来袭弹药" : "舰船"} // ${byBurn ? "主动辐射" : "被动侦获"}`, "SENSOR");
    if (type === "SHIP") this.setPhase("CONTACT", "FIRST TRACK", "首次接触");
  }

  // ══════════ 探测（规则 §5：点火/被动红外分级/光学/遮蔽/PING）══
  updateDetection() {
    for (const side of ["BLU", "RED"]) {
      const enemySide = side === "BLU" ? "RED" : "BLU";
      // 数据链：CIC 重构中的舰不贡献传感器（规则 §6/§13）
      const myAssets = this.ships.filter((s) => s.side === side && !s.dead && !this.cicReforming(s));
      const sensF = (a) => (a.systems.SENS > 0 ? (a.systems.SENS < a.sysMax * 0.5 ? 0.6 : 1) : 0.25);
      const bestF = myAssets.length ? Math.max(...myAssets.map(sensF)) : 0;

      // —— 舰船目标 ——
      for (const h of this.ships.filter((s) => s.side === enemySide)) {
        let c = this.sides[side].contacts.get(h.id);
        if (h.dead) continue;
        if (h.burnSig > this.t) { // 点火 = 全星系可见（不受遮蔽影响）
          if (!c) this.newContact(side, h, true);
          else { c.r = [...h.r]; c.v = [...h.v]; c.t = this.t; c.conf = 1; c.ghost = false; c.burnEventAt = this.t; c.burning = true; }
          continue;
        }
        // 被动红外：最近未被遮蔽的友方资产距离 vs 目标信号半径
        let seen = false;
        for (const a of myAssets) {
          if (segOccluded(a.r, h.r)) continue; // 行星遮蔽
          const d = V.norm(V.sub(a.r, h.r));
          const irR = this.sigRadius(h) * sensF(a);
          const optR = a.optical * sensF(a);
          // §8.4 轨道预测再捕获：幽灵航迹有预测轨道指引传感器往哪看，再捕获范围 ×1.4
          const hyster = c ? (c.ghost ? 1.4 : 1.15) : 1.0;
          if (d <= irR * hyster) { seen = true; break; }
          if (!inShadow(h.r) && d <= optR * hyster) { seen = true; break; } // 光学（阴影内失效）
        }
        if (seen) {
          if (!c) this.newContact(side, h, false);
          else { c.r = [...h.r]; c.v = [...h.v]; c.t = this.t; c.conf = 1; c.ghost = false; c.burning = false; c._ghostLogged = false; }
        } else if (c && !c.ghost) {
          c.ghost = true; c.burning = false;
          if (!c._ghostLogged) {
            c._ghostLogged = true;
            this.tg(side, `${c.label} // COLD // TRACK EXTRAPOLATING`, `${c.label} // 目标消失，航迹转入外推`, "SENSOR");
          }
        }
      }

      // —— 制导武器实体 ——
      for (const m of this.missiles.filter((m) => m.side === enemySide && !m.dead)) {
        let c = this.sides[side].contacts.get(m.id);
        let seen = false;
        for (const a of myAssets) {
          if (segOccluded(a.r, m.r)) continue;
          const d = V.norm(V.sub(a.r, m.r));
          if (d <= m.sig * sensF(a) * (c ? 1.15 : 1)) { seen = true; break; }
        }
        if (seen) {
          if (!c) this.newContact(side, m, false, "ORDNANCE");
          else { c.r = [...m.r]; c.v = [...m.v]; c.t = this.t; c.conf = 1; c.ghost = false; }
        } else if (c && !c.ghost) { c.ghost = true; }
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

  // ══════════ PING 主动雷达（规则 §5.4）══
  ping(s) {
    if (s.dead || s.systems.SENS <= 0) return;
    if (this.t < s.pingReadyAt) {
      this.tg(s.side, `${s.name} // PING DENIED // COOLDOWN ${Math.round(s.pingReadyAt - this.t)}s`,
        `${s.name} // 主动雷达冷却中 // 剩余${Math.round(s.pingReadyAt - this.t)}秒`, "SENSOR");
      return;
    }
    s.pingReadyAt = this.t + C.PING_COOLDOWN;
    s.heat = Math.min(s.heatCap * 1.2, s.heat + C.HEAT_PING);
    const enemySide = s.side === "BLU" ? "RED" : "BLU";
    this.tgAll(`ACTIVE RADAR PULSE // ${s.side === "BLU" ? s.name : "HOSTILE PING"}`,
      `侦获主动雷达脉冲 // ${s.side === "RED" ? s.name : "敌方位"}`, "PING");
    let revealed = 0;
    for (const h of this.ships.filter((x) => x.side === enemySide && !x.dead)) {
      const d = V.norm(V.sub(h.r, s.r));
      if (d <= s.pingR) {
        const c = this.sides[s.side].contacts.get(h.id);
        if (c) { c.r = [...h.r]; c.v = [...h.v]; c.t = this.t; c.conf = 1; c.ghost = false; c.burning = false; }
        else this.newContact(s.side, h, false);
        revealed++;
      } else if (d <= s.pingR * 2) {
        // 对方在 2× 距离外收到方位线接触（bearing-only，规则 §5.4）
        this.sides[enemySide].bearings.push({ t: this.t, from: s.name, dir: V.hat(V.sub(s.r, h.r)) });
      }
    }
    // ping 对制导武器同样有效
    for (const m of this.missiles.filter((x) => x.side === enemySide && !x.dead)) {
      const d = V.norm(V.sub(m.r, s.r));
      if (d <= s.pingR) {
        const c = this.sides[s.side].contacts.get(m.id);
        if (c) { c.r = [...m.r]; c.v = [...m.v]; c.t = this.t; c.conf = 1; c.ghost = false; }
        else this.newContact(s.side, m, false, "ORDNANCE");
        revealed++;
      }
    }
    this.tg(s.side, `${s.name} // PING COMPLETE // ${revealed} CONTACTS REFRESHED`,
      `${s.name} // 主动探测完成 // 刷新${revealed}个接触`, "PING");
  }

  // ══════════ 制导武器实体（规则 §3.2 / v0.0.3 §3.1）══
  launch(s, key, targetId, mode = null) {
    const def = WEAPONS[key];
    if (!def || (s.magazine[key] ?? 0) <= 0) return null;
    if (s.dead || s.systems.WEPN <= 0) return null;
    const mMode = mode ?? s.launchProfiles?.[key]?.fireMode ?? "guided";
    // 目标估值（感知保真：反舰弹吃航迹质量，拦截弹打弹用真值）
    let tgtEst = null;
    if (def.seekerClass === "ORDNANCE") {
      const mm = this.missiles.find((x) => x.id === targetId && !x.dead);
      if (mm) tgtEst = { r: mm.r, v: mm.v };
    } else {
      const c = this.sides[s.side].contacts.get(targetId);
      if (c) tgtEst = keplerProp(c.r, c.v, C.MU, this.t - c.t);
      else { const h = this.ship(targetId); if (h && !h.dead) tgtEst = { r: h.r, v: h.v }; }
    }
    // 离舰初速 kick（v0.0.3 §3.1：导弹高初速低Δv / 鱼雷低初速高Δv / 直射大踢速）
    let v0 = [...s.v];
    let kick = mMode === "ballistic" ? (def.ballisticKick ?? def.kick ?? 0) : (def.kick ?? 0);
    if (tgtEst && kick > 0) {
      let dir;
      if (mMode === "ballistic") { // 直射（v0.0.3 §8.2 终版）：扫 tof 求最小能量 Lambert 拦截解，
        // 发射冲量可变——解需要多少踢多少（上限 ballisticKick），踢后轨道精确过拦截点；
        // 优先选踢后不撞地的解，全线非法才认栽（§1.1 运行时兜底）
        let best = null, bestAny = null;
        for (let tof = 20; tof <= 300; tof += 10) {
          const tgtP = keplerProp(tgtEst.r, tgtEst.v, C.MU, tof);
          const sol = lambert(C.MU, s.r, tgtP.r, tof);
          if (!sol) continue;
          const dvV = V.sub(sol.v1, s.v);
          const dv = V.norm(dvV);
          if (dv < 0.005) continue;
          const k = Math.min(dv, kick);
          const legal = this.transferLegal(s.r, V.add(s.v, V.scale(V.hat(dvV), k)), { periMin: 1.02, apoMax: null });
          const score = dv + tof * 2e-4;
          if (!bestAny || score < bestAny.score) bestAny = { score, dir: V.hat(dvV), k };
          if (legal && (!best || score < best.score)) best = { score, dir: V.hat(dvV), k };
        }
        const pick = best || bestAny;
        if (pick) { dir = pick.dir; kick = pick.k; }
        else { // 全无解：退化指向直线提前点
          const d = V.norm(V.sub(tgtEst.r, s.r));
          dir = V.hat(V.sub(keplerProp(tgtEst.r, tgtEst.v, C.MU, d / kick).r, s.r));
        }
      } else {
        dir = V.hat(V.sub(tgtEst.r, s.r));
      }
      // 制导弹发射踢过合法性；直射已在搜索时优先取合法解（认栽时 §1.1 运行时兜底）
      while (kick > 0.001) {
        const vTry = V.add(s.v, V.scale(dir, kick));
        if (mMode === "ballistic" || this.transferLegal(s.r, vTry, { periMin: 1.02, apoMax: null })) { v0 = vTry; break; }
        kick *= 0.5;
      }
    }
    s.magazine[key]--;
    const m = {
      id: `M${++this.mslCounter}`, side: s.side, key, def, parentId: s.id, mode: mMode,
      seg: { r0: [...s.r], v0: [...v0], t0: this.t }, r: [...s.r], v: [...v0],
      dvLeft: def.dvCells * C.CELL,
      correctionsLeft: mMode === "ballistic" ? 0 : def.corrections, // 直射无中段修正
      targetId, state: "CRUISE", sig: def.sig, bornAt: this.t,
      deadline: this.t + def.tofMax, lastSolve: -999, dead: false, miss: false,
    };
    this.missiles.push(m);
    // 发射闪光 = 全场可见（直射模式踢速大，火光信号 ×1.5）
    s.burnSig = Math.max(s.burnSig, this.t + def.launchFlash * (mMode === "ballistic" ? 1.5 : 1));
    this.tgAll(
      `LAUNCH DETECTED // ${def.names.BLU}${mMode === "ballistic" ? " [BALLISTIC]" : ""} // FROM ${s.side === "BLU" ? s.name : "HOSTILE"}`,
      `侦获导弹发射 // ${def.names.RED}${mMode === "ballistic" ? "（直射）" : ""} // 载机：${s.side === "RED" ? s.name : "敌舰"}`, "LAUNCH");
    for (const side of ["BLU", "RED"]) {
      if (side === s.side) continue;
      this.newContact(side, m, true, "ORDNANCE");
      const cc = this.sides[side].contacts.get(s.id);
      if (cc) { cc.r = [...s.r]; cc.v = [...s.v]; cc.t = this.t; cc.conf = 1; cc.ghost = false; }
    }
    this.setPhase("ENGAGED", "ORDNANCE AWAY", "弹药离架");
    return m;
  }

  // 制导：巡航段按计划弹道，末端导引头截获后连续追踪
  guideMissiles(dt) {
    for (const m of this.missiles) {
      if (m.dead) continue;
      const p = keplerProp(m.seg.r0, m.seg.v0, C.MU, this.t - m.seg.t0);
      m.r = p.r; m.v = p.v;
      if (V.norm(m.r) < C.PLANET_R) { this.missileEnd(m, "IMPACT-PLANET"); continue; } // v0.0.3 §1 撞地自毁
      if (this.t > m.deadline) { this.missileEnd(m, "TIMEOUT"); continue; }

      const isInterceptor = m.def.seekerClass === "ORDNANCE";
      // 目标真值（拦截弹打弹，反舰弹打舰）
      const tgt = isInterceptor
        ? this.missiles.find((x) => x.id === m.targetId && !x.dead)
        : this.ship(m.targetId);
      if (!tgt || tgt.dead) { this.missileEnd(m, "TARGET GONE"); continue; }

      const dTruth = V.norm(V.sub(tgt.r, m.r));
      if (m.minD === undefined || dTruth < m.minD) m.minD = dTruth; // 全程最近接近距离（平衡仪表）
      // 导引头截获（冷目标减半，规则 §3.2）；拦截弹目标不冷
      let seekR = m.def.seeker;
      if (!isInterceptor && this.isCold(tgt)) seekR *= 0.5;
      // 不可逃逸区（v0.0.3 §5.2）：剩余 Δv 充裕（>30%）、tGo<45s、已进入 2×导引头距离——
      // 目标在此区域内任何机动都逃不出弹的修正包络，转实时跟踪（连续 PN）
      const relVz = V.sub(tgt.v, m.v);
      const closingZ = Math.max(0.0005, -V.dot(V.sub(tgt.r, m.r), relVz) / Math.max(dTruth, 1e-9));
      const tGoZ = dTruth / closingZ;
      const nez = !isInterceptor && m.dvLeft > 0.3 * m.def.dvCells * C.CELL && tGoZ < 45 && dTruth <= seekR * 2;
      // §8.2：直射弹按弹道解的 tGo 提前进末端归航（它"知道"自己的拦截解，不等导引头截获）
      const balTerm = m.mode === "ballistic" && !isInterceptor && tGoZ < 30;
      if (m.state === "CRUISE" && (dTruth <= seekR || nez || balTerm)) {
        m.state = "TERMINAL";
        const how = dTruth <= seekR ? "SEEKER LOCK" : nez ? "NEZ TRACKING" : "TERMINAL HOMING";
        const howZh = dTruth <= seekR ? "导引头截获目标" : nez ? "进入不可逃逸区，转实时跟踪" : "弹道解到点，末端归航";
        this.tg(m.side, `${m.def.names[m.side]} // ${how} // ${isInterceptor ? "ORDNANCE" : this.sides[m.side].contacts.get(tgt.id)?.label || tgt.name}`,
          `${m.def.names[m.side]} // ${howZh}`, "GUIDE");
      }

      // 命中判定（§8.2 近炸引信：按战斗部参数化 proxRadius——爆破战斗部破片云杀伤，
      // 大装药大半径；AP/撞击杀伤必须直接命中）
      const hitR = isInterceptor ? C.MSL_HIT_R : C.SHIP_HIT_R;
      const proxR = !isInterceptor && m.def.warhead === "BLAST" ? Math.max(hitR, m.def.proxRadius ?? hitR * 2.5) : hitR;
      if (dTruth <= proxR) {
        if (isInterceptor) {
          if (this.rng() < m.def.killP) {
            tgt.dead = true;
            this.tgAll(`INTERCEPT CONFIRMED // ${m.def.names.BLU}`, `拦截确认 // ${m.def.names.RED}命中来袭弹药`, "INTERCEPT");
          } else { this.missileEnd(m, "INTERCEPT MISS"); continue; }
        } else {
          const prox = dTruth > hitR;
          this.tg(tgt.side, `${tgt.name} // ${prox ? "PROX DETONATION" : "IMPACT"} // ${m.def.names[tgt.side]}`,
            `${tgt.name} // ${prox ? "近炸" : "中弹"} // ${m.def.names[tgt.side]}战斗部${prox ? "近炸破片" : "命中"}`, "DAMAGE");
          this.applyDamage(tgt, prox ? m.def.dmg * 0.5 : m.def.dmg, null, { aimSys: null, precise: false });
        }
        this.missileEnd(m, isInterceptor ? "KILLED" : "IMPACT");
        continue;
      }

      // 制导修正。v0.0.3 §8.2：直射弹中段零修正不变，但保留末端导引头归航（烧剩余 Δv）
      const canCorrect = m.mode === "ballistic"
        ? m.state === "TERMINAL"
        : (m.def.datalink
          ? (this.ship(m.parentId) && !this.ship(m.parentId).dead) // 数据链：母舰存活
          : m.correctionsLeft > 0);
      if (m.dvLeft > 1e-6 && canCorrect) {
        if (m.state === "TERMINAL" || (m.def.datalink && this.t - m.lastSolve > 2)) {
          // 比例追踪（简化）：朝预测拦截点修正，连续小脉冲
          const relV = V.sub(tgt.v, m.v);
          const closing = Math.max(0.0005, -V.dot(V.sub(tgt.r, m.r), relV) / Math.max(dTruth, 1e-9));
          const tGo = Math.min(60, dTruth / closing);
          const aimPt = keplerProp(tgt.r, tgt.v, C.MU, tGo).r; // §8.2：提前点走引力弧，不走直线
          const vDes = V.scale(V.sub(aimPt, m.r), 1 / Math.max(tGo, 1));
          const dvNeed = V.sub(vDes, m.v);
          // 末端全权修正（鱼雷冲刺 ×1.6 / 直射 ×2）；巡航数据链 0.5 率
          const dvMax = Math.min(m.dvLeft, 0.006 * dt * (m.state === "TERMINAL" ? (m.key === "torp" ? 1.6 : m.mode === "ballistic" ? 2 : 1) : 0.5));
          const n = V.norm(dvNeed);
          if (n > 1e-9 && dvMax > 1e-9) {
            const dvVec = V.scale(dvNeed, Math.min(1, dvMax / n));
            // v0.0.3 §1/§3.1：末端修正允许轨道穿星（撞地认栽），巡航段连续修正必须保轨道安全
            if (m.state === "TERMINAL" || this.transferLegal(m.r, V.add(m.v, dvVec), { periMin: 1.02, apoMax: null })) {
              m.v = V.add(m.v, dvVec);
              m.dvLeft -= V.norm(dvVec);
              m.seg = { r0: [...m.r], v0: [...m.v], t0: this.t };
              m.lastSolve = this.t;
            }
          }
        } else if (m.state === "CRUISE" && m.correctionsLeft > 0) {
          // 中段修正（v0.0.3 §5.2 + §8.4）：
          // 触发：初始解 / 目标变轨（燃烧信号）。§8.4 扩展——幽灵航迹 conf≥0.6
          // 也允许预测性重解（轨道预测制导：目标不机动时幽灵轨道是可信的）。
          const trk = this.trackOf(m.side, m.targetId);
          const due = m.lastSolve < 0 || (trk?.burning && this.t - m.lastSolve > 3);
          const trkUsable = trk && (!trk.ghost || trk.conf >= 0.6);
          if (due && trkUsable) {
            // §8.4 激进拦截：扫 tof 20–600s，取"预算内最早到达"的合法解
            // （旧版 d×120 启发式让鱼雷带着燃料空转好几个轨道周期）；
            // 预算内无可行解才退最小 dv 解（耐心模式）。鱼雷留 30% 末端预算。
            const reserve = m.key === "torp" ? 0.3 * m.def.dvCells * C.CELL : 0;
            const avail = Math.max(0, m.dvLeft - reserve);
            let bestFast = null, bestCheap = null;
            for (let tof = 20; tof <= 600; tof += 10) {
              const tgtP = keplerProp(trk.r, trk.v, C.MU, tof);
              const sol = lambert(C.MU, m.r, tgtP.r, tof);
              if (!sol || !this.transferLegal(m.r, sol.v1, { periMin: 1.02, apoMax: null })) continue; // §1 弹体不限远拱点
              const dv = V.norm(V.sub(sol.v1, m.v));
              if (!bestCheap || dv < bestCheap.dv) bestCheap = { sol, dv, tof };
              if (dv <= avail * 0.7) { bestFast = { sol, dv, tof }; break; } // 升序扫描，第一个可行=最早
            }
            const pick = bestFast || bestCheap;
            if (pick && avail > 0.001 && pick.dv > 0.0005) {
              const dvVec = V.sub(pick.sol.v1, m.v);
              // 部分修正会改变燃后速度方向，必须对缩放后的实际轨道重新过合法性，
              // 逐级降档取第一个安全解，全不安全则放弃本轮修正（宁可脱靶不撞地）
              for (const k of [1, 0.7, 0.4, 0.2]) {
                const scale = Math.min(1, avail / pick.dv) * k;
                if (scale <= 0.05) break;
                const vNew = V.add(m.v, V.scale(dvVec, scale));
                if (!this.transferLegal(m.r, vNew, { periMin: 1.02, apoMax: null })) continue;
                m.v = vNew; m.dvLeft -= pick.dv * scale; m.correctionsLeft--;
                m.seg = { r0: [...m.r], v0: [...m.v], t0: this.t };
                m.lastSolve = this.t;
                if (trk.ghost) this.tg(m.side, `${m.def.names[m.side]} // PREDICTIVE SOLUTION // GHOST CONF ${trk.conf.toFixed(2)} // TOF ${pick.tof}s`,
                  `${m.def.names[m.side]} // 预测性重解 // 幽灵航迹 conf ${trk.conf.toFixed(2)} // ${pick.tof}秒后到达`, "GUIDE");
                else if (scale < 1) this.tg(m.side, `${m.def.names[m.side]} // PARTIAL MIDCOURSE // BUDGET ${(avail / C.CELL).toFixed(2)} GRID`,
                  `${m.def.names[m.side]} // 中段部分修正 // 预算/安全受限`, "GUIDE");
                break;
              }
            }
          }
        }
      }
      // 脱靶判定：末端且距离持续拉大（§8.2：记录脱靶距离供平衡分析）
      if (m.state === "TERMINAL") {
        const closingRate = -V.dot(V.sub(tgt.r, m.r), V.sub(tgt.v, m.v)) / Math.max(dTruth, 1e-9);
        if (closingRate < 0 && m.dvLeft < 0.002) {
          this.tg(m.side, `${m.def.names[m.side]} // OVERSHOT // MIN PASS ${(m.minD ?? dTruth).toFixed(3)}DU`,
            `${m.def.names[m.side]} // 脱靶 // 最近接近${(m.minD ?? dTruth).toFixed(3)}DU`, "GUIDE");
          m.dead = true; m._purge = true; continue;
        }
      }
    }
    // 清理弹体接触
    for (const side of ["BLU", "RED"])
      for (const [id, c] of this.sides[side].contacts)
        if (c.type === "ORDNANCE") {
          const m = this.missiles.find((x) => x.id === id);
          if (!m || m.dead) this.sides[side].contacts.delete(id);
        }
    this.missiles = this.missiles.filter((m) => !m._purge);
  }

  missileEnd(m, why) {
    m.dead = true; m._purge = true;
    if (why !== "IMPACT" && why !== "KILLED")
      this.tg(m.side, `${m.def.names[m.side]} // ${why}`, `${m.def.names[m.side]} // ${why === "OVERSHOT" ? "脱靶自毁" : why === "TIMEOUT" ? "航程耗尽自毁" : why === "IMPACT-PLANET" ? "撞地自毁" : "目标丢失自毁"}`, "GUIDE");
  }

  // ══════════ v0.0.3 §8.3 舰队齐射协调（SATCO）══════════
  // 反舰弹对机动目标不零散发射：首发舰建立协同窗口（自家 tof + 集结裕度），
  // 僚舰按各自 tof 倒排发射时刻 → 所有弹同秒进入末端，目标单次规避躲不掉全部。
  // 鱼雷（慢速压制）/拦截弹不参与；站与瘫痪目标不规避，无需协调。
  salvoTofEst(s, key, targetId, mode) {
    const c = this.sides[s.side].contacts.get(targetId);
    if (!c) return 60;
    const est = keplerProp(c.r, c.v, C.MU, this.t - c.t);
    const d = V.norm(V.sub(est.r, s.r));
    if (mode === "ballistic") return Math.min(240, Math.max(20, d / (WEAPONS[key].ballisticKick ?? 0.08)));
    return Math.min(300, Math.max(30, d * 120));
  }

  // 返回该舰应延迟的秒数（0 = 立即自行开火）。
  // 非阻塞设计（§8.3 修正版）：首发舰立即开火并广播自己的到达时刻作为窗口，
  // 僚舰弹快则倒排延迟、赶不上就照常打——协调只在"白赚同步"时生效，绝不压火力密度。
  salvoCoordinate(s, key, target, mode) {
    if (this.noSatco) return 0; // 测试对照开关
    if (key === "torp" || key === "interceptor") return 0; // 压制/点防御不协调
    if (target.station || target.systems.PROP <= 0) return 0; // 不会躲的目标直接打
    const side = this.sides[s.side];
    const myTof = this.salvoTofEst(s, key, target.id, mode);
    const sv = side.salvo;
    const fresh = sv && sv.targetId === target.id && this.t < sv.windowT - 2;
    if (!fresh) {
      // 我立即开火，到达时刻即协同窗口
      side.salvo = { targetId: target.id, windowT: this.t + myTof };
      this.tg(s.side, `${s.name} // SALVO WINDOW OPEN // ${target.name} // MY ARRIVAL T+${Math.round(myTof)}s // WINGMEN TIME-ON-TARGET`,
        `${s.name} // 齐射窗口开启 // 目标${target.name} // 我弹${Math.round(myTof)}秒后到达 // 僚舰向此刻对齐`, "PLAN");
      return 0;
    }
    const launchAt = sv.windowT - myTof;
    // §8.3 实验结论：大延迟是净亏损（错失修正窗口+火力密度下降），只对齐小偏差（≤8s）
    if (launchAt < this.t + 2 || launchAt - this.t > 8) return 0;
    this.tg(s.side, `${s.name} // SALVO JOIN // ${target.name} // LAUNCH IN ${Math.round(launchAt - this.t)}s // SIMO TERMINAL`,
      `${s.name} // 齐射报名 // 目标${target.name} // ${Math.round(launchAt - this.t)}秒后发射 // 同时进入末段`, "PLAN");
    return launchAt - this.t;
  }

  // ══════════ 交战与毁伤（规则 §3/§6/§7）══
  processCombat(dt) {
    this.activeBeams = []; // 每步重建（回放美术）
    for (const sd of ["BLU", "RED"]) { // §8.3：过期协同窗口清理
      const sv = this.sides[sd].salvo;
      if (sv && this.t > sv.windowT + 10) this.sides[sd].salvo = null;
    }
    for (const s of this.ships) {
      if (s.dead || s.systems.WEPN <= 0) continue;
      const roe = s.roeOverride || s.planRoe || this.sides[s.side].roe;
      if (roe.weapons === "HOLD") continue;

      let chLeft = this.channels(s);
      const used = new Set();

      // ── 1. 对来袭弹药（最高优先）──
      const incoming = this.missiles.filter((m) => !m.dead && m.side !== s.side &&
        (m.targetId === s.id || this.ships.some((f) => f.id === m.targetId && f.side === s.side)));
      for (const m of incoming) {
        const d = V.norm(V.sub(m.r, s.r));
        // 近防武器拦截
        for (const mt of s.mounts) {
          if (chLeft <= 0) break;
          if (used.has(mt) || mt.def.track < 0.5 || mt.def.kind === "GUIDED") continue;
          if (d > mt.def.range) continue;
          used.add(mt); chLeft--;
          this.activeBeams.push({ from: [...s.r], to: [...m.r], kind: mt.def.kind === "LASER" ? "pdl" : "gat", side: s.side });
          const relV = V.norm(V.sub(m.v, s.v));
          let p = C.PD_BASE_P * dt * Math.min(2, Math.max(0.1, C.V_REF / Math.max(relV, 0.001)));
          if (mt.def.kind === "LASER") { p *= mt.def.pdBonus || 1.5; this.heatFire(s, mt.def.heatPerSec * dt); }
          if (this.rng() < p) {
            m.dead = true; m._purge = true;
            this.tg(s.side, `${s.name} // ${this.wname(mt, s.side)} // KILL // INBOUND ORDNANCE`,
              `${s.name} // ${this.wname(mt, s.side)} // 拦截成功 // 来袭弹药被摧毁`, "PD");
            this.setPhase("ENGAGED", "PD KILL", "近防拦截");
          }
          s.lastFiredAt = this.t;
        }
        // 拦截弹发射
        const prof = DEFAULT_PROFILES.interceptor;
        if ((s.magazine.interceptor ?? 0) > (s.mounts.find((x) => x.key === "interceptor")?.profile.reserve ?? prof.reserve)) {
          const already = this.missiles.some((x) => !x.dead && x.parentId === s.id && x.targetId === m.id);
          if (!already && d < 0.35 && chLeft > 0 && roe.weapons !== "HOLD") {
            this.launch(s, "interceptor", m.id);
          }
        }
      }

      // ── 2. 反舰武器分配 ──
      // 选目标：conf 够 + 估值在包线内 + TIGHT 限制
      let target = null, targetEst = null, targetD = Infinity;
      for (const [id, c] of this.sides[s.side].contacts) {
        if (c.type !== "SHIP" || c.conf < C.CONF_FIRE) continue;
        const h = this.ship(id);
        if (!h || h.dead) continue;
        // v0.0.3 §4.5 打沉停火：残废目标（结构<15% 或武器推进全毁）不再分配火力，留给它漂流
        if (!h.station && (h.systems.STRUCT < 0.15 * h.sysMax || (h.systems.WEPN <= 0 && h.systems.PROP <= 0))) continue;
        if (roe.weapons === "TIGHT" && this.t - h.lastFiredAt > 30 && !s.station) continue;
        const est = keplerProp(c.r, c.v, C.MU, this.t - c.t);
        const dEst = V.norm(V.sub(est.r, s.r));
        // v0.0.3 §8.3 集中火力：协同窗口激活期间，窗口目标优先于最近目标
        const svPrio = this.sides[s.side].salvo && this.t < this.sides[s.side].salvo.windowT + 5
          && this.sides[s.side].salvo.targetId === id && dEst <= 0.4; //  cap 在反舰包线内，防选了打不到的目标
        if (svPrio) { target = h; targetEst = est; targetD = dEst; break; }
        if (dEst < targetD) { target = h; targetEst = est; targetD = dEst; }
      }
      if (target) {
        for (const mt of s.mounts) {
          const def = mt.def;
          if (def.kind === "GUIDED") continue;
          if (def.track >= 0.5 && !target) continue; // 纯近防不主动反舰（保留通道）
          const [rMin, rMax] = mt.profile.engageRange || [0, def.range];
          if (targetD < rMin || targetD > Math.min(rMax, def.range)) continue;
          if (chLeft <= 0 && used.size > 0) break;
          if (!used.has(mt)) { if (chLeft <= 0) break; used.add(mt); chLeft--; }
          const relV = V.norm(V.sub(target.v, s.v));
          if (relV > (def.relVWindow ?? 99) * C.V_REF) continue;
          if (def.maxCross && relV > def.maxCross * C.V_REF) continue; // 重型激光跟踪极限
          s.lastFiredAt = this.t;
          this.setPhase("ENGAGED", "WEAPONS FREE IN EFFECT", "交战开始");

          if (def.kind === "KINETIC") {
            if (this.t < mt.cooldown) continue;
            if (mt.ammo !== null && mt.ammo < def.ammoPerShot) continue;
            mt.cooldown = this.t + def.rofInt;
            if (mt.ammo !== null) mt.ammo -= def.ammoPerShot;
            this.heatFire(s, def.heatPerShot);
            // 弹丸飞行时间 + 提前量解算（用估值，判定用真值）
            const tof = targetD / def.mv;
            const aimPt = keplerProp(targetEst.r, targetEst.v, C.MU, tof).r;
            this.projectiles.push({
              tImpact: this.t + tof, fireT: this.t, firePos: [...s.r], shooterId: s.id, targetId: target.id,
              aimPt, dmg: def.dmg * (1 - (1 - def.falloff) * (targetD / def.range)),
              hitR: def.hitR, wname: this.wname(mt, s.side), mountKey: mt.key,
            });
            if (s.firingTarget !== target.id) {
              s.firingTarget = target.id;
              const c = this.sides[s.side].contacts.get(target.id);
              this.tg(s.side, `${s.name} // ${this.wname(mt, s.side)} ON ${c ? c.label : target.name} // REL ${(relV / C.V_REF).toFixed(2)}`,
                `${s.name} // ${this.wname(mt, s.side)} 对${c ? c.label : target.name}开火 // 相对速度${(relV / C.V_REF).toFixed(2)}`, "WEAPONS");
            }
          } else if (def.kind === "LASER") {
            if (this.t < s.laserLockoutUntil) continue;
            // 衍射衰减
            const fall = 1 - 0.5 * (targetD / def.range);
            const dmg = def.dps * fall * dt;
            this.heatFire(s, def.heatPerSec * dt);
            this.activeBeams.push({ from: [...s.r], to: [...target.r], kind: mt.key, side: s.side });
            const aimSys = (roe.aim && roe.aim !== "AUTO" ? roe.aim : mt.profile.aim) || null;
            this.applyDamage(target, dmg, s, { aimSys: aimSys !== "AUTO" ? aimSys : null, precise: !!def.precise });
            if (s.firingTarget !== target.id) {
              s.firingTarget = target.id;
              this.tg(s.side, `${s.name} // ${this.wname(mt, s.side)} DWELL ON ${target.name}`,
                `${s.name} // ${this.wname(mt, s.side)} 持续照射${target.name}`, "WEAPONS");
            }
          }
        }

        // ── 制导武器齐射（波纹）──
        for (const key of Object.keys(s.magazine)) {
          if (key === "interceptor") continue;
          const p2 = s.launchProfiles?.[key] || DEFAULT_PROFILES[key];
          if (!p2) continue;
          if ((s.magazine[key] ?? 0) <= (p2.reserve ?? 0)) continue;
          const tConf = this.sides[s.side].contacts.get(target.id)?.conf ?? 0;
          if (targetD > (p2.autoRange ?? p2.launchRange) || tConf < 0.5) continue; // 自动发射要包线内 + 航迹可信
          const cdKey = `${key}:${target.id}`;
          if (this.t < (s.launchCooldowns[cdKey] ?? -1)) continue;
          const queued = s.launcherQueues.find((q) => q.key === key);
          if (!queued && s.magazine[key] > 0) {
            const n = Math.min(p2.salvo, s.magazine[key] - (p2.reserve ?? 0));
            if (n > 0) {
              // v0.0.3 §3.1.2：缠斗窗口内高速快照自动用直射模式（当炮弹打）
              const relVq = V.norm(V.sub(target.v, s.v));
              let mode = p2.fireMode ?? ((targetD < 0.25 && relVq > C.V_REF) ? "ballistic" : "guided");
              if (mode === "ballistic" && !target.station) {
                // v0.0.3 §8.2 直射火力纪律：目标在机动（烧蚀信号近 90s 内）或弹道飞行时间过长
                // （>35s，机动目标的位移远超末端修正包络）→ 直射必脱靶，改打制导弹道
                const c2 = this.sides[s.side].contacts.get(target.id);
                const seenManeuver = c2 && (c2.burning || this.t - (c2.burnEventAt ?? -999) < 90);
                const tofEst = targetD / Math.max(0.01, WEAPONS[key].ballisticKick ?? WEAPONS[key].kick ?? 0.05);
                if (seenManeuver || tofEst > 35) mode = "guided";
              }
              // v0.0.3 §8.3：齐射协调——返回延迟秒数，各舰倒排发射时刻实现同时末段
              const delay = this.salvoCoordinate(s, key, target, mode);
              s.launcherQueues.push({ key, targetId: target.id, count: n, nextAt: this.t + delay, mode });
              s.launchCooldowns[cdKey] = this.t + (p2.salvoCooldown ?? 60); // 齐射后冷却，防泼水
              this.tg(s.side, `${s.name} // RIPPLE ${WEAPONS[key].names[s.side]} ×${n}${mode === "ballistic" ? " [BALLISTIC SNAP]" : ""}${delay > 1 ? ` // COORD T-${Math.round(delay)}s` : ""} // SALVO AWAY`,
                `${s.name} // ${WEAPONS[key].names[s.side]}齐射${n}枚${mode === "ballistic" ? "（直射快照）" : ""}${delay > 1 ? ` // 协同待射${Math.round(delay)}秒` : ""} // 波纹放出`, "LAUNCH");
            }
          }
        }
      }
    }

    // 波纹齐射队列推进
    for (const s of this.ships) {
      for (const q of s.launcherQueues) {
        // §8.3：协同待射期间目标死亡/航迹注销 → 齐射流产，省弹药
        const tgtDead = this.ship(q.targetId)?.dead ||
          (!this.ship(q.targetId) && !this.sides[s.side].contacts.has(q.targetId));
        if (tgtDead) {
          this.tg(s.side, `${s.name} // SALVO SCRUBBED // TARGET GONE`, `${s.name} // 齐射流产 // 目标已不存在`, "PLAN");
          q.count = 0; continue;
        }
        if (this.t >= q.nextAt && q.count > 0) {
          this.launch(s, q.key, q.targetId, q.mode);
          q.count--; q.nextAt = this.t + (DEFAULT_PROFILES[q.key].interval ?? 8);
        }
      }
      s.launcherQueues = s.launcherQueues.filter((q) => q.count > 0);
    }

    // 动能弹丸命中判定（真值）
    for (const pr of this.projectiles) {
      if (this.t < pr.tImpact) continue;
      pr._done = true;
      const tgt = this.ship(pr.targetId);
      if (!tgt || tgt.dead) continue;
      const d = V.norm(V.sub(tgt.r, pr.aimPt));
      if (d <= pr.hitR) {
        this.applyDamage(tgt, pr.dmg, this.ship(pr.shooterId), { aimSys: null, precise: false });
        tgt.lastFiredAt = this.t; // 被打的一方知道遭袭
      } else {
        this.tg(tgt.side, `${tgt.name} // NEAR MISS // ${pr.wname} ROUND`, `${tgt.name} // 近失弹 // ${pr.wname}`, "WEAPONS");
      }
    }
    this.projectiles = this.projectiles.filter((p) => !p._done);
  }

  // 产热入口
  heatFire(s, q) {
    s.heat = Math.min(s.heatCap * 1.2, s.heat + q);
  }

  // ── 毁伤：七系统权重落点（规则 §6）──
  applyDamage(t, dmg, src, { aimSys = null, precise = false } = {}) {
    if (t.dead) return;
    t.lastAttackedAt = this.t;
    let sys;
    if (precise && aimSys && t.systems[aimSys] > 0) {
      sys = aimSys; // 主炮激光：必中所瞄
    } else {
      // 权重随机落点；aim 修正：目标 ×3、其余 ×0.5
      const w = {};
      for (const k of Object.keys(t.systems)) {
        if (t.systems[k] <= 0) { w[k] = 0; continue; }
        let base = k === "RADI" ? (t.radDeployed ? HIT_WEIGHTS.RADI_DEPLOYED : HIT_WEIGHTS.RADI) : HIT_WEIGHTS[k];
        if (aimSys) base *= (k === aimSys ? 3 : 0.5);
        w[k] = base;
      }
      const total = Object.values(w).reduce((a, b) => a + b, 0);
      let roll = this.rng() * total;
      sys = "STRUCT";
      for (const [k, v] of Object.entries(w)) { roll -= v; if (roll <= 0) { sys = k; break; } }
    }
    const before = t.systems[sys];
    t.systems[sys] = Math.max(0, before - dmg);
    const half = t.sysMax * 0.5;
    if (before > half && t.systems[sys] <= half)
      this.tg(t.side, `${t.name} // DC REPORT // ${sys} DEGRADED`, `${t.name} // 损管报告 // ${sys}系统效能减半`, "DAMAGE");
    if (before > 0 && t.systems[sys] <= 0) this.systemDestroyed(t, sys);
  }

  systemDestroyed(t, sys) {
    this.tg(t.side, `${t.name} // DC REPORT // ${sys} DESTROYED`, `${t.name} // 损管报告 // ${sys}系统被摧毁`, "DAMAGE");
    if (sys === "PROP" && t.intent) { t.intent = null; this.tg(t.side, `${t.name} // ADRIFT`, `${t.name} // 丧失机动能力，转入漂流`, "DAMAGE"); }
    if (sys === "RADI") this.tg(t.side, `${t.name} // RADIATORS LOST // PASSIVE COOLING ONLY`, `${t.name} // 散热板被摧毁 // 仅剩蒙皮被动排热`, "DAMAGE");
    if (sys === "TANK") {
      const frac = t.fuel / Math.max(t.fuelMax, 1e-9);
      t.fuel = 0;
      this.tg(t.side, `${t.name} // PROPELLANT TANK BREACHED // ALL REM DV LOST`, `${t.name} // 推进剂罐破裂 // 剩余燃料全失`, "DAMAGE");
      if (this.rng() < frac) { // 殉爆概率 = 剩余燃料百分比
        this.tgAll(`${t.name} // SECONDARY EXPLOSION // PROPELLANT DETONATION`, `${t.name} // 推进剂殉爆`, "DAMAGE");
        t.systems.STRUCT = Math.max(0, t.systems.STRUCT - 60);
        if (t.systems.STRUCT <= 0) { this.killShip(t, "STRUCTURAL BREAKUP // 殉爆解体"); }
      }
    }
    if (sys === "STRUCT") this.killShip(t, "STRUCTURAL BREAKUP");
    if (sys === "CIC") {
      if (!t.auxCic) {
        // 指挥链重构（规则 §6）：240s 断链，备用 CIC 半效能上线
        t.auxCic = true;
        t.cicReformUntil = this.t + C.CIC_REFORM;
        t.roeOverride = { weapons: "TIGHT", aim: "AUTO" };
        this.tgAll(`${t.name} // CIC DESTROYED // COMMAND NET DOWN // REFORMING ${C.CIC_REFORM}s`,
          `${t.name} // 指挥中枢被摧毁 // 数据链中断，指挥链重构${C.CIC_REFORM}秒`, "DAMAGE");
      } else {
        this.killShip(t, "AUX CIC DESTROYED // 失控");
      }
    }
  }

  killShip(t, why) {
    t.dead = true; t.intent = null; t.intentQueue = []; t.burnSig = -1;
    this.tgAll(`${t.name} // KILLED // ${why}`, `${t.name} // 战损 // ${why}`, "DAMAGE");
    // 死舰注销（v0.0.3 §2.3 sim 侧）：各方航迹登记即刻除名
    for (const side of ["BLU", "RED"]) {
      if (this.sides[side].contacts.delete(t.id))
        this.tg(side, `TRACK CLOSED // TARGET DESTROYED`, `航迹注销 // 目标已被摧毁`, "INTEL");
    }
  }

  // ══════════ 热管理（规则 §4）══════════
  processHeat(dt) {
    for (const s of this.ships) {
      if (s.dead) continue;
      s.heat += C.HEAT_BASELINE * dt;
      if (s.burnSig > this.t) s.heat += C.HEAT_BURN * dt; // 点火窗口
      const canDeploy = s.systems.RADI > 0;
      const deployed = s.radDeployed && canDeploy;
      s.heat -= (deployed ? s.coolDeployed : C.COOL_RETRACTED) * dt;
      s.heat = Math.max(0, s.heat);
      // 紧急排热：强制展开 60s + 激光锁死（规则 §4）
      if (s.heat >= s.heatCap && this.t > s.emergencyCoolUntil) {
        s.emergencyCoolUntil = this.t + 60;
        s.laserLockoutUntil = this.t + 60;
        if (canDeploy) s.radDeployed = true;
        this.tg(s.side, `${s.name} // HEAT CRITICAL // EMERGENCY RADIATOR DEPLOY // LASERS OFFLINE 60s`,
          `${s.name} // 热临界 // 紧急排热展开 // 激光离线60秒`, "HEAT");
      }
      if (this.t > s.emergencyCoolUntil && !s.radDeployed) s.radDeployed = false;
    }
    // CIC 重构完成：备用 CIC 上线
    for (const s of this.ships) {
      if (s.auxCic && s.cicReformUntil > 0 && this.t >= s.cicReformUntil && !s.dead) {
        s.cicReformUntil = -1;
        s.systems.CIC = C.AUX_CIC;
        s.roeOverride = null;
        this.tg(s.side, `${s.name} // AUX CIC ONLINE // COMMAND RESTORED (REDUCED)`,
          `${s.name} // 备用指挥中枢上线 // 指挥恢复（降效）`, "DAMAGE");
      }
    }
  }

  // ══════════ 条令反射（规则 §9，最小集：自动规避）══════════
  processDoctrine(dt) {
    for (const s of this.ships) {
      if (s.dead || s.station || s.doctrine.evade !== "AUTO") continue;
      if (this.t < s.evadeCooldownUntil || !this.canManeuver(s) || this.cicReforming(s)) continue;
      if (s.intent && s.intent.task === "EVADE") continue;
      for (const m of this.missiles) {
        if (m.dead || m.side === s.side || m.targetId !== s.id) continue;
        const d = V.norm(V.sub(m.r, s.r));
        const relV = V.norm(V.sub(m.v, s.v));
        const eta = d / Math.max(relV, 0.001);
        if (eta < 60 && d < 0.3) {
          this.tg(s.side, `${s.name} // DOCTRINE: AUTO-EVADE // INBOUND ${m.def.names[s.side]} ETA ${Math.round(eta)}s`,
            `${s.name} // 条令触发：自动规避 // 来袭${m.def.names[s.side]} ETA ${Math.round(eta)}秒`, "DOCTRINE");
          s.evadeCooldownUntil = this.t + 45;
          // 规避后还俗：被打断的意图压回队列，EVADE 完成后自动接续（规则 §9/§13）
          const prev = s.intent && s.intent.task !== "EVADE"
            ? { task: s.intent.task, targetId: s.intent.targetId, params: s.intent.params } : null;
          if (prev) s.intentQueue.unshift(prev);
          this.issueIntent(s, { task: "EVADE", params: { aggression: 0.8 } });
          break;
        }
      }
    }
  }

  // ══════════ 推进一个逻辑步 ══════════
  step(dt = C.DT) {
    this.t += dt;
    for (const s of this.ships) {
      const p = keplerProp(s.seg.r0, s.seg.v0, C.MU, this.t - s.seg.t0);
      s.r = p.r; s.v = p.v;
      if (!s.dead && V.norm(s.r) < C.PLANET_R) this.killShip(s, "PLANET IMPACT // 坠毁"); // v0.0.3 §1 运行时兜底
    }
    this.processIntents(dt);
    this.guideMissiles(dt);
    this.updateDetection();
    this.processCombat(dt);
    this.processHeat(dt);
    this.processDoctrine(dt);
    this.processPlans(dt);
  }

  // ══════════ 终端全量转储（规则 §8）══════════
  snapshot(verbose = true) {
    const out = [];
    out.push(`\n${"═".repeat(78)}\nFULL STATE DUMP ${fmtT(this.t)}  [v${this.version}]\n${"═".repeat(78)}`);
    for (const s of this.ships) {
      const el = elements(s.r, s.v, C.MU);
      const fc = Math.max(0, Math.round(this.cells(s)));
      const cellsBar = "▮".repeat(Math.min(fc, 20)) + "▯".repeat(Math.max(0, Math.min(20, Math.round(s.fuelMax / C.CELL)) - fc));
      const sysStr = Object.entries(s.systems).map(([k, v]) => `${k} ${Math.round(v)}`).join("/");
      const heatBar = `${Math.round(s.heat)}/${s.heatCap}${s.radDeployed ? " RAD-OUT" : " RAD-IN"}`;
      const mag = Object.entries(s.magazine).map(([k, v]) => `${WEAPONS[k].names[s.side]}×${v}`).join(" ");
      out.push(
        `${s.name} [${s.clsName}] ${s.side}${s.dead ? " ☠DEAD" : ""}${this.cicReforming(s) ? " ⛔CIC-REFORM" : ""}${s.burnSig > this.t ? " 🔥SIG" : ""}`,
        `\n  r=${V.norm(s.r).toFixed(3)}DU a=${el.a.toFixed(3)} e=${el.e.toFixed(3)} inc=${el.inc.toFixed(1)}° T=${isFinite(el.period) ? el.period.toFixed(0) + "s" : "ESC"}`,
        `\n  fuel ${cellsBar} ${this.cells(s).toFixed(2)}格  heat ${heatBar}  channels ${this.channels(s)}/${s.channelsBase}`,
        `\n  sys: ${sysStr}`,
        `\n  mag: ${mag || "—"}  intent: ${s.intent ? `${s.intent.task}${s.intent.targetId ? "→" + s.intent.targetId : ""} [${s.intent.stage}]` : "—"}${s.intentQueue.length ? ` (+${s.intentQueue.length} queued)` : ""}`
      );
    }
    const aliveM = this.missiles.filter((m) => !m.dead);
    out.push(`\n── ORDNANCE IN FLIGHT (${aliveM.length}) ──`);
    for (const m of aliveM) {
      const tgt = m.def.seekerClass === "ORDNANCE" ? m.targetId : (this.ship(m.targetId)?.name || m.targetId);
      out.push(`  ${m.id} ${m.def.names[m.side]} [${m.state}] → ${tgt}  dvLeft ${(m.dvLeft / C.CELL).toFixed(2)}格  T-${Math.max(0, Math.round(m.deadline - this.t))}s`);
    }
    for (const side of ["BLU", "RED"]) {
      out.push(`\n── ${side} CONTACT PICTURE (ROE: ${(this.sides[side].roe.weapons)}) ──`);
      const cs = [...this.sides[side].contacts.values()];
      if (!cs.length) out.push("  (no contacts)");
      for (const c of cs) {
        const age = this.t - c.t;
        const p = keplerProp(c.r, c.v, C.MU, age);
        const el = elements(p.r, p.v, C.MU);
        out.push(`  ${c.label} [${c.type}/${c.clsGuess}] conf=${c.conf.toFixed(2)} ${c.ghost ? `GHOST age=${age.toFixed(0)}s` : "FRESH"}  a=${el.a.toFixed(2)} e=${el.e.toFixed(2)} inc=${el.inc.toFixed(1)}°`);
      }
      const bs = this.sides[side].bearings.filter((b) => this.t - b.t < 300);
      for (const b of bs) out.push(`  ⚡BEARING-ONLY: ${b.from} 方位 [${b.dir.map((x) => x.toFixed(2)).join(",")}] age=${Math.round(this.t - b.t)}s`);
    }
    out.push(`\n── PAIRWISE (真值，仅调试终端可见) ──`);
    for (let i = 0; i < this.ships.length; i++)
      for (let j = i + 1; j < this.ships.length; j++) {
        const a = this.ships[i], b = this.ships[j];
        out.push(`  ${a.name} ↔ ${b.name}: d=${V.norm(V.sub(a.r, b.r)).toFixed(3)}DU  relV=${(V.norm(V.sub(a.v, b.v)) / C.V_REF).toFixed(2)}${segOccluded(a.r, b.r) ? "  [OCCLUDED]" : ""}`);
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

  stateHash() {
    const snap = {
      ships: this.ships.map((s) => ({
        id: s.id,
        r: s.r.map((x) => +x.toFixed(6)), v: s.v.map((x) => +x.toFixed(6)),
        fuel: +s.fuel.toFixed(6), heat: +s.heat.toFixed(3), rad: s.radDeployed,
        sys: Object.fromEntries(Object.entries(s.systems).map(([k, v]) => [k, +v.toFixed(3)])),
        mag: s.magazine, dead: s.dead,
      })),
      msl: this.missiles.filter((m) => !m.dead).map((m) => ({
        id: m.id, r: m.r.map((x) => +x.toFixed(6)), v: m.v.map((x) => +x.toFixed(6)), dv: +m.dvLeft.toFixed(6),
      })),
    };
    return createHash("sha256").update(JSON.stringify(snap)).digest("hex").slice(0, 16);
  }
}

// ══════════ 舰长 AI / 战斗计划（规则 §13）══ 以原型方法挂载，保持类体稳定 ══════════

// Plan = { name, phases: [{ name, roe?, radiators?, intents?: [...], ask?: {timeout,default},
//          triggers: [{when, ...params, goto}] }] }
// 触发器词汇：contact{conf} / range{d,conf} / attacked{within} / intentDone / magEmpty /
//             fuelBelow{cells} / timeout{t} / phase{is}
// 目标占位符：'@nearest'（最近敌舰航迹）/ '@attacker'（最近攻击者）/ 字面 id

World.prototype.assignPlan = function (s, plan) {
  s.plan = { ...plan, idx: -1, phaseEnteredAt: this.t };
  this.tg(s.side, `${s.name} // PLAN LOADED // ${plan.name}`, `${s.name} // 战斗计划装定 // ${plan.name}`, "PLAN");
  this.planGoto(s, 0);
};

World.prototype.resolveTarget = function (s, spec) {
  if (!spec) return null;
  if (!spec.startsWith("@")) return spec;
  const contacts = [...this.sides[s.side].contacts.values()].filter((c) =>
    c.type === "SHIP" && c.conf >= 0.35 && !this.ship(c.id)?.dead); // 不给尸体派目标
  if (spec === "@attacker") {
    const atk = this.ships.find((x) => x.side !== s.side && Math.abs(x.lastFiredAt - s.lastAttackedAt) < 2 && !x.dead);
    if (atk && this.sides[s.side].contacts.has(atk.id)) return atk.id;
  }
  if (spec === "@nearest" || spec === "@attacker") {
    let best = null, bd = Infinity;
    for (const c of contacts) {
      const est = keplerProp(c.r, c.v, C.MU, this.t - c.t);
      const d = V.norm(V.sub(est.r, s.r));
      // v0.0.3 §8.4：幽灵航迹目标距离打 1.5 折——优先打看得清的，打幽灵的解质量差
      const dEff = d * (c.ghost ? 1.5 : 1);
      if (dEff < bd) { bd = dEff; best = c.id; }
    }
    return best;
  }
  return null;
};

World.prototype.evalTrigger = function (s, tr) {
  const side = this.sides[s.side];
  switch (tr.when) {
    case "contact":
      return [...side.contacts.values()].some((c) => c.type === "SHIP" && c.conf >= (tr.conf ?? 0.5));
    case "range":
      return [...side.contacts.values()].some((c) => {
        if (c.type !== "SHIP" || c.conf < (tr.conf ?? 0.5)) return false;
        const est = keplerProp(c.r, c.v, C.MU, this.t - c.t);
        return V.norm(V.sub(est.r, s.r)) <= tr.d;
      });
    case "attacked":
      return this.t - s.lastAttackedAt < (tr.within ?? 30);
    case "intentDone":
      return !s.intent && s.intentQueue.length === 0;
    case "magEmpty":
      return Object.entries(s.magazine).filter(([k]) => k !== "interceptor")
        .every(([k, v]) => v <= ((DEFAULT_PROFILES[k]?.reserve) ?? 0));
    case "fuelBelow":
      return this.cells(s) < tr.cells;
    case "timeout":
      return this.t - s.plan.phaseEnteredAt >= tr.t;
    case "phase":
      return this.phase === tr.is;
    default:
      return false;
  }
};

World.prototype.planGoto = function (s, idx) {
  const ph = s.plan.phases[idx];
  if (!ph) return;
  s.plan.idx = idx;
  s.plan.phaseEnteredAt = this.t;
  s.plan.failCount = 0; // v0.0.3 §4：每阶段独立计失败次数
  s.plan.holdPhase = false; s.plan.retryAt = undefined; s.plan.retryIntent = null;
  s.proposal = null;
  this.tg(s.side, `${s.name} // PLAN PHASE → ${ph.name}`, `${s.name} // 计划阶段转换 → ${ph.name}`, "PLAN");
  if (ph.roe) {
    let aim = ph.aim || "AUTO";
    if (aim === "@random") aim = ["PROP", "WEPN", "CIC", "STRUCT"][Math.floor(this.rng() * 4)]; // 舰长个人瞄准偏好
    s.planRoe = { weapons: ph.roe, aim };
    this.tg(s.side, `${s.name} // PLAN ROE // ${ph.roe}${ph.aim ? " AIM " + ph.aim : ""}`,
      `${s.name} // 计划交战规则 // ${ph.roe}`, "ROE");
  }
  if (ph.radiators !== undefined && s.systems.RADI > 0) {
    s.radDeployed = !!ph.radiators;
    this.tg(s.side, `${s.name} // RADIATORS ${s.radDeployed ? "DEPLOYED" : "RETRACTED"} (PLAN)`,
      `${s.name} // 散热板${s.radDeployed ? "展开" : "收起"}（计划）`, "HEAT");
  }
  if (ph.intents && ph.intents.length && !s.station) {
    if (ph.ask) {
      // 请示（规则 §13.2）：附报价摘要，超时走默认值
      s.proposal = {
        phaseIdx: idx, intents: ph.intents,
        timeoutAt: this.t + (ph.ask.timeout ?? 45) * (0.8 + this.rng() * 0.4), // 超时时长 ±20% 抖动
        def: ph.ask.default ?? "reject",
        gotoAccept: ph.ask.gotoAccept, gotoReject: ph.ask.gotoReject,
      };
      const first = ph.intents[0];
      this.tg(s.side,
        `${s.name} // PROPOSAL // ${first.task} ${first.targetId || ""} agg ${first.params?.aggression ?? "-"} // AWAITING HQ ${Math.round(s.proposal.timeoutAt - this.t)}s // DEFAULT ${s.proposal.def.toUpperCase()}`,
        `${s.name} // 请示 // 拟${first.task === "INTERCEPT" ? "截击" : first.task === "RENDEZVOUS" ? "交会" : first.task}${first.targetId || ""} // 候复${Math.round(s.proposal.timeoutAt - this.t)}秒 // 逾期默认${s.proposal.def === "accept" ? "批准" : "驳回"}`,
        "PROPOSE");
    } else {
      this.issuePlanIntents(s, ph.intents);
    }
  }
};

World.prototype.issuePlanIntents = function (s, intents) {
  const resolved = intents.map((i) => {
    const out = { ...i, targetId: i.targetId ? this.resolveTarget(s, i.targetId) : undefined };
    // 舰长个人风格：aggression ±0.15 抖动（播种 RNG）
    if (out.params?.aggression !== undefined)
      out.params = { ...out.params, aggression: Math.min(1, Math.max(0, out.params.aggression + (this.rng() - 0.5) * 0.3)) };
    return out;
  });
  const [first, ...rest] = resolved;
  if (first?.targetId === null) { // 占位符解析不到目标
    this.tg(s.side, `${s.name} // PLAN INTENT SKIPPED // NO TARGET`, `${s.name} // 计划意图跳过 // 无目标`, "PLAN");
    return;
  }
  s.intentQueue.push(...rest);
  this.issueIntent(s, first);
};

World.prototype.acceptProposal = function (s, auto = false) {
  const p = s.proposal;
  if (!p) return;
  s.proposal = null;
  this.tg(s.side, `${s.name} // PROPOSAL ${auto ? "AUTO-ACCEPTED (TIMEOUT DEFAULT)" : "ACCEPTED BY HQ"}`,
    `${s.name} // 请示${auto ? "逾期默认批准" : "获司令部批准"}`, "PROPOSE");
  this.issuePlanIntents(s, p.intents);
  if (p.gotoAccept !== undefined) this.planGoto(s, p.gotoAccept);
};

World.prototype.rejectProposal = function (s, auto = false) {
  const p = s.proposal;
  if (!p) return;
  s.proposal = null;
  this.tg(s.side, `${s.name} // PROPOSAL ${auto ? "AUTO-REJECTED (TIMEOUT DEFAULT)" : "REJECTED BY HQ"}`,
    `${s.name} // 请示${auto ? "逾期默认驳回" : "被司令部驳回"}`, "PROPOSE");
  if (p.gotoReject !== undefined) this.planGoto(s, p.gotoReject);
};

// ─── v0.0.3 §4.1/4.2 onFail 兜底 ───────────────────────────────────────────
// 阶段字段 onFail:{retry, backoff, then}。意图失败时：retry 未用尽 → 挂起阶段触发器，
// backoff 秒后（±20% 抖动）从当前状态重发同一意图；用尽 → 走 then
// （阶段序号 / "DISENGAGE" / "DRIFT" / "LOITER" / 省略=交舰长战术菜单）。
World.prototype.planOnFail = function (s, failed, en) {
  const ph = s.plan?.phases?.[s.plan.idx];
  const of = ph?.onFail;
  if (!of) return false;
  s.plan.failCount = (s.plan.failCount ?? 0) + 1;
  if (s.plan.failCount <= (of.retry ?? 0) && failed) {
    s.plan.retryIntent = { task: failed.task, targetId: failed.targetId, params: failed.params };
    const wait = (of.backoff ?? 30) * (0.8 + this.rng() * 0.4);
    s.plan.retryAt = this.t + wait;
    s.plan.holdPhase = true;
    this.tg(s.side,
      `${s.name} // PLAN ONFAIL // ${en} // RETRY ${s.plan.failCount}/${of.retry} IN ${Math.round(wait)}s // TRIGGERS HELD`,
      `${s.name} // 计划兜底 // ${Math.round(wait)}秒后重试(${s.plan.failCount}/${of.retry}) // 阶段触发器挂起`, "PLAN");
    return true;
  }
  return this.planOnFailThen(s, of.then);
};

World.prototype.planOnFailThen = function (s, then) {
  if (then === undefined || then === "TACTICS") return false; // 交舰长战术菜单
  if (typeof then === "number") { this.planGoto(s, then); return true; }
  if (then === "DISENGAGE") {
    this.tg(s.side, `${s.name} // PLAN ONFAIL // DISENGAGE`, `${s.name} // 计划兜底 // 脱离接触`, "PLAN");
    s.intentQueue.push({ task: "HOLD" });
    this.issueIntent(s, { task: "ORBIT", params: { altitude: V.norm(s.r) + 0.5 } });
    return true;
  }
  this.tg(s.side, `${s.name} // PLAN ONFAIL // ${then}`, `${s.name} // 计划兜底 // ${then === "DRIFT" ? "漂流待命" : "原地驻守"}`, "PLAN");
  return true; // DRIFT / LOITER：保持惯性，不做任何事
};

// ─── v0.0.3 §4.3 舰长战术菜单 ──────────────────────────────────────────────
// 无计划 / 计划耗尽 / onFail 缺位时的自主战术，按载具配置涌现，冷却 60s：
//  有炮有弹有燃料 → SLASH（掠过式截击）｜有鱼雷 → SNIPE（远距伴飞狙杀阵位）
//  只有反舰弹 → KITE（风筝阵位）｜啥都没 → DISENGAGE（升轨驻守）
World.prototype.captainTactics = function (s, reason) {
  if (s.dead || s.station || !this.canManeuver(s)) return;
  if (s.intent || s.intentQueue.length || s.proposal) return;
  if (this.t - (s._tacticAt ?? -999) < 60) return;
  s._tacticAt = this.t;
  const tid = this.resolveTarget(s, "@nearest");
  const fuelFrac = s.fuel / s.fuelMax;
  // 目标估值距离：太远的目标不强求接触（SHADOW/掠袭解必超燃料线，试了也是白费电报）
  let dEst = Infinity;
  if (tid) {
    const c = this.sides[s.side].contacts.get(tid);
    if (c) dEst = V.norm(V.sub(keplerProp(c.r, c.v, C.MU, this.t - c.t).r, s.r));
  }
  const reachable = tid && dEst < 1.5;
  const hasGun = s.systems.WEPN > 0 &&
    s.mounts.some((m) => m.def.kind === "KINETIC" && m.def.track < 0.5 && (m.ammo === null || m.ammo > 0));
  const hasTorp = (s.magazine.torp ?? 0) > (DEFAULT_PROFILES.torp?.reserve ?? 0);
  const hasAsm = ["sasm", "hasm"].some((k) => (s.magazine[k] ?? 0) > (DEFAULT_PROFILES[k]?.reserve ?? 0));
  let intent = null, label = "";
  if (reachable && hasGun && fuelFrac > 0.4) {
    intent = { task: "INTERCEPT", targetId: tid, params: { arrival: "PASS", aggression: 0.55 + this.rng() * 0.3 } };
    label = "SLASH 高速掠袭";
  } else if (reachable && hasTorp && fuelFrac > 0.25) {
    intent = { task: "SHADOW", targetId: tid, params: { standoff: 0.6 } };
    label = "SNIPE 鱼雷狙杀阵位";
  } else if (reachable && hasAsm && fuelFrac > 0.25) {
    intent = { task: "SHADOW", targetId: tid, params: { standoff: 0.3 } };
    label = "KITE 导弹风筝阵位";
  } else {
    s.intentQueue.push({ task: "HOLD" });
    intent = { task: "ORBIT", params: { altitude: V.norm(s.r) + 0.5 } };
    label = "DISENGAGE 脱离整补";
  }
  if (s._tacticLabel !== label) { // 同一战术重复执行不重复发电报（防刷屏）
    this.tg(s.side, `${s.name} // CAPTAIN TACTICS // ${label} // ${reason}`,
      `${s.name} // 舰长自主战术 // ${label} // ${reason}`, "PLAN");
    s._tacticLabel = label;
  }
  this.issueIntent(s, intent);
};

World.prototype.processPlans = function (dt) {
  for (const s of this.ships) {
    if (s.dead || this.cicReforming(s)) continue; // CIC 重构 = 舰长断线
    if (!s.plan) { // v0.0.3 §4.4：无计划舰船由战术菜单接管
      if (!s.station) this.captainTactics(s, "NO PLAN");
      continue;
    }
    if (s.proposal) {
      if (this.t >= s.proposal.timeoutAt) {
        if (s.proposal.def === "accept") this.acceptProposal(s, true);
        else this.rejectProposal(s, true);
      }
      continue; // 候复期间不评估其他触发器
    }
    // 舰长反应延迟：触发命中后 2–10s（播种随机）才真正转阶段
    if (s.plan.pending) {
      if (this.t >= s.plan.pending.at) {
        const g = s.plan.pending.goto;
        s.plan.pending = null;
        this.planGoto(s, g);
      }
      continue;
    }
    // v0.0.3 §4.1：onFail 重试窗口——挂起触发器，到期从当前状态重发失败意图
    if (s.plan.holdPhase) {
      if (s.plan.retryAt !== undefined && this.t >= s.plan.retryAt) {
        const ri = s.plan.retryIntent;
        s.plan.retryAt = undefined; s.plan.retryIntent = null; s.plan.holdPhase = false;
        let tid = ri?.targetId;
        if (tid && tid.startsWith("@")) tid = this.resolveTarget(s, tid);
        const tgtAlive = !tid || (this.ship(tid) && !this.ship(tid).dead) ||
          (!this.ship(tid) && this.sides[s.side].contacts.has(tid)); // 站等无实体目标看航迹
        if (ri && tgtAlive) {
          this.tg(s.side, `${s.name} // PLAN RETRY // ${ri.task} ${tid || ""} // FROM PRESENT STATE`,
            `${s.name} // 计划重试 // 自当前位置重发${ri.task}`, "PLAN");
          this.issueIntent(s, { task: ri.task, targetId: tid, params: ri.params });
        } else {
          // 重试对象已沉没/航迹注销 → 按 onFail.then 善后，无 then 交战术菜单
          this.tg(s.side, `${s.name} // PLAN RETRY CANCELLED // TARGET GONE`,
            `${s.name} // 重试取消 // 目标已不存在`, "PLAN");
          const of = s.plan.phases[s.plan.idx]?.onFail;
          if (!of || !this.planOnFailThen(s, of.then)) this.captainTactics(s, "RETRY TARGET GONE");
        }
      }
      continue;
    }
    const ph = s.plan.phases[s.plan.idx];
    // v0.0.3 §4.4：计划耗尽/终态阶段闲置 → 舰长战术菜单（内有 60s 冷却）
    if (!ph || !ph.triggers || !ph.triggers.length) {
      if (!s.intent && !s.intentQueue.length) this.captainTactics(s, ph ? "PLAN TERMINAL IDLE" : "PLAN COMPLETE");
      continue;
    }
    for (const tr of ph.triggers) {
      if (this.evalTrigger(s, tr)) {
        s.plan.pending = { goto: tr.goto, at: this.t + 2 + this.rng() * 8 };
        break;
      }
    }
  }
};
