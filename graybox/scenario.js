// graybox/scenario.js — 场景定义（战斗记录的初始态势部分）v0.0.2
// 含舰长战斗计划（规则 §13）：零输入对局 = 双方舰长按计划自主交战。
import { World, C } from "./sim.js";
import { circularState, ellipseFromApsides } from "./physics.js";

const MU = C.MU;

// ── 舰长战斗计划 ──
// RED 护卫舰：潜伏 → 交会突击（昆仑自主；精卫需请示，逾期默认批准）→ 弹尽撤离
// v0.0.3 §4：撤离只是整补——有弹有油 240s 后再次突击（突击环），弹尽才固守待命
const PLAN_RED_ASSAULT = (ask) => ({
  name: ask ? "破障突击(请示制)" : "破障突击",
  phases: [
    { name: "潜伏接敌", roe: "TIGHT", radiators: false,
      triggers: [{ when: "range", d: 0.5, conf: 0.4, goto: 1 }, { when: "attacked", within: 60, goto: 1 }] },
    { name: "交会突击", roe: "FREE",
      intents: [{ task: "RENDEZVOUS", targetId: "STA", params: { aggression: 0.6 } }],
      ask: ask ? { timeout: 30, default: "accept" } : undefined,
      onFail: { retry: 2, backoff: 60, then: 3 }, // v0.0.3 §4：突击失败重试两次，不成转撤离
      triggers: [{ when: "intentDone", goto: 2 }, { when: "fuelBelow", cells: 0.9, goto: 3 }] },
    { name: "贴站缠斗", roe: "FREE",
      triggers: [{ when: "fuelBelow", cells: 0.9, goto: 3 }, { when: "timeout", t: 600, goto: 3 }] },
    { name: "撤离整补", roe: "TIGHT",
      intents: [{ task: "ORBIT", params: { altitude: 1.2 } }, { task: "HOLD" }],
      triggers: [{ when: "magEmpty", goto: 4 }, { when: "timeout", t: 240, goto: 1 }] },
    { name: "耗尽固守", roe: "TIGHT",
      intents: [{ task: "HOLD" }],
      triggers: [] },
  ],
});

// BLU 驱逐舰：待命 → 拦截最近敌舰 → 伴飞监视 → 低燃料回高轨；
// v0.0.3 §4：回收阶段发现新接触即回到拦截（巡逻环，威胁不清零不收兵）
const PLAN_BLU_PATROL = {
  name: "防区巡逻",
  phases: [
    { name: "待命", roe: "TIGHT", intents: [{ task: "HOLD" }],
      triggers: [{ when: "contact", conf: 0.5, goto: 1 }, { when: "attacked", within: 60, goto: 1 }] },
    { name: "拦截", roe: "FREE",
      intents: [{ task: "INTERCEPT", targetId: "@nearest", params: { aggression: 0.6, arrival: "MATCH" } }],
      onFail: { retry: 2, backoff: 40 }, // v0.0.3 §4：拦截失败重试，用尽交舰长战术菜单
      triggers: [{ when: "intentDone", goto: 2 }, { when: "fuelBelow", cells: 0.8, goto: 3 }] },
    { name: "伴飞监视", roe: "FREE",
      intents: [{ task: "SHADOW", targetId: "@nearest", params: { standoff: 0.1 } }],
      onFail: { retry: 1, backoff: 30, then: 3 }, // 伴飞不成转回收
      triggers: [{ when: "intentDone", goto: 3 }, { when: "fuelBelow", cells: 0.8, goto: 3 }] },
    { name: "回收", roe: "TIGHT",
      intents: [{ task: "ORBIT", params: { altitude: 1.6 } }],
      triggers: [{ when: "contact", conf: 0.5, goto: 1 }] },
  ],
};

// BLU 空间站：值守 → 交战（站无机动，计划只管 ROE/散热板）
const PLAN_STA = {
  name: "防区值守",
  phases: [
    { name: "值守", roe: "TIGHT", triggers: [{ when: "range", d: 0.8, conf: 0.5, goto: 1 }, { when: "attacked", within: 120, goto: 1 }] },
    { name: "交战", roe: "FREE", aim: "WEPN", triggers: [] },
  ],
};

// 场景：TERRA 低轨防区（沿用 v0.0.1 态势，换装 v0.0.2 舰船级别 + 舰长计划）。
// 更大的「天门攻防」剧本另行设计（见 rules_v0.0.2 §2）。
export function buildWorld(seed = 7, withPlans = true) {
  const w = new World(seed);

  // BLU：空间站 LEO r=1.35，双驱高轨 r=2.6
  const sta = circularState(MU, 1.35, 0.0);
  const STA = w.addShip({ id: "STA", name: "KESTREL", side: "BLU", clsKey: "tianmen_sta", r: sta.r, v: sta.v });
  const d1 = circularState(MU, 2.6, 0.8);
  const D1 = w.addShip({ id: "DDG1", name: "ARCLIGHT", side: "BLU", clsKey: "kestrel_dd", r: d1.r, v: d1.v });
  const d2 = circularState(MU, 2.6, 3.3);
  const D2 = w.addShip({ id: "DDG2", name: "BARROW", side: "BLU", clsKey: "kestrel_dd", r: d2.r, v: d2.v });

  // RED：昆仑 T=493s，近拱点在 π 交点，t≈246.5s 与空间站相遇
  const k = ellipseFromApsides(MU, 1.45, 6.45, Math.PI, 22, "apo");
  const K = w.addShip({ id: "KUNLUN", name: "昆仑", side: "RED", clsKey: "yunhan_ffg", r: k.r, v: k.v });
  // 精卫 T=595s，近拱点在 0 交点，t≈297.5s 到达，第二轴
  const j = ellipseFromApsides(MU, 1.45, 7.5, 0, 22, "apo");
  const J = w.addShip({ id: "JINGWEI", name: "精卫", side: "RED", clsKey: "yunhan_ffg", r: j.r, v: j.v });

  if (withPlans) {
    w.assignPlan(STA, PLAN_STA);
    w.assignPlan(D1, PLAN_BLU_PATROL);
    w.assignPlan(D2, PLAN_BLU_PATROL);
    w.assignPlan(K, PLAN_RED_ASSAULT(false));
    w.assignPlan(J, PLAN_RED_ASSAULT(true)); // 请示制：验证提案-超时机制
  }
  return w;
}

// ══════════ 场景二：天门攻防（大规模 LEO 空间站攻防，平衡测试床）══════════
// RED 守：天门站 + 三护卫舰（双贴身护航 + 一高轨巡逻）。
// BLU 攻：三驱逐舰双轴向椭圆潜入 + 一艘鱼雷压制舰中距站位。

// RED 贴身护航：伴站 → 遇袭/敌近 → 迎战最近者 → 低燃料撤离
const PLAN_RED_ESCORT = {
  name: "贴身护航",
  phases: [
    { name: "伴站", roe: "TIGHT", intents: [{ task: "SHADOW", targetId: "TIA", params: { standoff: 0.06 } }],
      triggers: [{ when: "attacked", within: 90, goto: 1 }, { when: "range", d: 0.45, conf: 0.5, goto: 1 }] },
    { name: "迎战", roe: "FREE", aim: "@random",
      intents: [{ task: "INTERCEPT", targetId: "@nearest", params: { aggression: 0.55, arrival: "MATCH" } }],
      onFail: { retry: 2, backoff: 40 }, // v0.0.3 §4
      triggers: [{ when: "intentDone", goto: 2 }, { when: "fuelBelow", cells: 0.9, goto: 3 }] },
    { name: "近域缠斗", roe: "FREE", aim: "@random",
      intents: [{ task: "INTERCEPT", targetId: "@nearest", params: { aggression: 0.35, arrival: "MATCH" } }],
      onFail: { retry: 1, backoff: 30 },
      triggers: [{ when: "fuelBelow", cells: 0.9, goto: 3 }, { when: "timeout", t: 900, goto: 0 }, { when: "intentDone", goto: 2 }] },
    { name: "撤离", roe: "TIGHT", intents: [{ task: "ORBIT", params: { altitude: 1.1 } }, { task: "HOLD" }], triggers: [] },
  ],
};

// RED 高轨巡逻：驻守 → 接触 → 截击
const PLAN_RED_PATROL = {
  name: "高轨巡逻",
  phases: [
    { name: "驻守", roe: "TIGHT", intents: [{ task: "HOLD" }],
      triggers: [{ when: "contact", conf: 0.5, goto: 1 }, { when: "attacked", within: 90, goto: 1 }] },
    { name: "截击", roe: "FREE", aim: "@random",
      intents: [{ task: "INTERCEPT", targetId: "@nearest", params: { aggression: 0.5, arrival: "MATCH" } }],
      onFail: { retry: 2, backoff: 40 }, // v0.0.3 §4
      triggers: [{ when: "intentDone", goto: 2 }, { when: "fuelBelow", cells: 1.0, goto: 3 }] },
    { name: "追击监视", roe: "FREE",
      intents: [{ task: "SHADOW", targetId: "@nearest", params: { standoff: 0.12 } }],
      onFail: { retry: 1, backoff: 30 },
      triggers: [{ when: "fuelBelow", cells: 1.0, goto: 3 }] },
    { name: "回收", roe: "TIGHT", intents: [{ task: "ORBIT", params: { altitude: 0.9 } }], triggers: [] },
  ],
};

// BLU 突击（三艘主攻驱逐共用，起始轨道错轴）
const PLAN_BLU_ASSAULT = (ask) => ({
  name: ask ? "天门突击(请示制)" : "天门突击",
  phases: [
    { name: "潜入", roe: "TIGHT", radiators: false,
      triggers: [{ when: "range", d: 0.9, conf: 0.4, goto: 1 }, { when: "attacked", within: 90, goto: 1 }] },
    { name: "交会突击", roe: "FREE", aim: "@random",
      intents: [{ task: "RENDEZVOUS", targetId: "TIA", params: { aggression: 0.65 } }],
      ask: ask ? { timeout: 35, default: "accept" } : undefined,
      onFail: { retry: 2, backoff: 60, then: 3 }, // v0.0.3 §4：突击失败重试两次，不成转撤离
      triggers: [{ when: "intentDone", goto: 2 }, { when: "fuelBelow", cells: 0.9, goto: 3 }] },
    { name: "贴站缠斗", roe: "FREE", aim: "@random",
      intents: [{ task: "INTERCEPT", targetId: "TIA", params: { aggression: 0.35, arrival: "MATCH" } }],
      onFail: { retry: 1, backoff: 30 },
      triggers: [{ when: "fuelBelow", cells: 0.7, goto: 3 }, { when: "timeout", t: 720, goto: 3 }, { when: "intentDone", goto: 2 }] },
    { name: "撤离", roe: "TIGHT",
      intents: [{ task: "ORBIT", params: { altitude: 1.4 } }, { task: "HOLD" }], triggers: [] },
  ],
});

// BLU 鱼雷压制舰：中距站位持续雷压，弹尽撤离
const PLAN_BLU_STANDOFF = {
  name: "鱼雷压制",
  phases: [
    { name: "站位", roe: "TIGHT", intents: [{ task: "HOLD" }],
      triggers: [{ when: "contact", conf: 0.5, goto: 1 }] },
    { name: "雷压", roe: "FREE", // 鱼雷 autoRange 1.2 内自动波纹
      triggers: [{ when: "magEmpty", goto: 2 }, { when: "fuelBelow", cells: 1.0, goto: 2 }, { when: "timeout", t: 900, goto: 2 }] },
    { name: "撤离", roe: "TIGHT",
      intents: [{ task: "ORBIT", params: { altitude: 1.8 } }], triggers: [] },
  ],
};

export function buildTianmen(seed = 7, withPlans = true) {
  const w = new World(seed);

  // RED 守方：天门站 LEO r=1.35 inc 10°
  const sta = circularState(MU, 1.35, 0.0, 10);
  const TIA = w.addShip({ id: "TIA", name: "天门", side: "RED", clsKey: "tianmen_sta", r: sta.r, v: sta.v });
  // 贴身护航双舰：同轨错相
  const e1 = circularState(MU, 1.35, 0.35, 10);
  const E1 = w.addShip({ id: "FFG1", name: "云汉", side: "RED", clsKey: "yunhan_ffg", r: e1.r, v: e1.v });
  const e2 = circularState(MU, 1.35, -0.35, 10);
  const E2 = w.addShip({ id: "FFG2", name: "赤水", side: "RED", clsKey: "yunhan_ffg", r: e2.r, v: e2.v });
  // 高轨巡逻：r=1.9
  const p1 = circularState(MU, 1.9, 2.2, 16);
  const P1 = w.addShip({ id: "FFG3", name: "祁连", side: "RED", clsKey: "yunhan_ffg", r: p1.r, v: p1.v });

  // BLU 攻方：三艘主攻驱逐，时间对准（近拱点过站窗口 ≈ T+5.8/6.6/5.75min，收敛于 1 分钟内）
  // 对准原理：所有轨道面绕 x 轴共节点线，近拱点必须压在 ph=0/π 且空间站同时转到位
  // v0.0.3 §3.2 倾角地形：攻方轨道面错开 14°–22°（共节点线保持过站对准），
  // 交会时相对速度更高、缠斗窗口更短，逼攻方用掠袭而不是贴站站桩
  const a1 = ellipseFromApsides(MU, 1.42, 8.5, Math.PI, 18, "apo");   // t_peri 347s, 站相位 π+0.14 ✓
  const A1 = w.addShip({ id: "DDG1", name: "ARCLIGHT", side: "BLU", clsKey: "kestrel_dd", r: a1.r, v: a1.v });
  const a2 = ellipseFromApsides(MU, 1.42, 9.4, 0, 22, "apo");          // t_peri 394s, 站相位 ≈0 ✓
  const A2 = w.addShip({ id: "DDG2", name: "BARROW", side: "BLU", clsKey: "kestrel_dd", r: a2.r, v: a2.v });
  const a3 = ellipseFromApsides(MU, 1.45, 8.46, Math.PI, 14, "apo");   // t_peri 345s, 站相位 ≈π ✓
  const A3 = w.addShip({ id: "DDG3", name: "CINDER", side: "BLU", clsKey: "kestrel_dd", r: a3.r, v: a3.v });
  // 鱼雷压制舰：中距圆轨道 r=2.35（距站 ~1.0 DU），改装鱼雷舱（8 雷），低倾角 6°
  const s1 = circularState(MU, 2.35, 1.8, 6);
  const S1 = w.addShip({ id: "DDG4", name: "WARLOCK", side: "BLU", clsKey: "kestrel_dd", r: s1.r, v: s1.v,
    magazine: { sasm: 0, torp: 8 } });

  if (withPlans) {
    w.assignPlan(TIA, {
      name: "天门值守",
      phases: [
        { name: "值守", roe: "TIGHT", triggers: [{ when: "range", d: 0.9, conf: 0.4, goto: 1 }, { when: "attacked", within: 120, goto: 1 }] },
        { name: "交战", roe: "FREE", aim: "WEPN", triggers: [] },
      ],
    });
    w.assignPlan(E1, PLAN_RED_ESCORT);
    w.assignPlan(E2, PLAN_RED_ESCORT);
    w.assignPlan(P1, PLAN_RED_PATROL);
    w.assignPlan(A1, PLAN_BLU_ASSAULT(false));
    w.assignPlan(A2, PLAN_BLU_ASSAULT(true)); // 请示制
    w.assignPlan(A3, PLAN_BLU_ASSAULT(false));
    w.assignPlan(S1, PLAN_BLU_STANDOFF);
  }

  w.scenMeta = {
    name: "tianmen-assault",
    stationId: "TIA", attackerSide: "BLU", defenderSide: "RED",
    attackerIds: ["DDG1", "DDG2", "DDG3", "DDG4"],
  };
  return w;
}

export const SCENARIOS = { terra: buildWorld, tianmen: buildTianmen };
