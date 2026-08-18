// graybox/data.js — v0.0.2 装备与舰船参数表（规则 §2/§3/§7，数值为草案）
// 双阵营命名：names.BLU 英语 / names.RED 中文。类内无硬分类，角色由参数涌现。

export const WEAPONS = {
  // ── 无制导动能：命中=火控解算，弹丸有飞行时间，不可拦截 ──
  coilgun: {
    names: { BLU: 'Mk.24 "Halberd"', RED: "震雷-3" },
    kind: "KINETIC", mv: 0.02, range: 0.12, dmg: 30, rofInt: 6,
    heatPerShot: 4, ammoPerShot: 2, relVWindow: 2.0, track: 0.2, hitR: 0.004,
    falloff: 0.5, // 最大射程处伤害比例
  },
  gatling: {
    names: { BLU: 'Mk.15 "Goalkeeper"', RED: "织女-1" },
    kind: "KINETIC", mv: 0.012, range: 0.06, dmg: 2, rofInt: 0.1,
    heatPerShot: 0.5, ammoPerShot: 0.1, relVWindow: 1.0, track: 0.8, hitR: 0.003,
    falloff: 0.5,
  },
  // ── 定向能：无飞行时间，驻留锁定，伤害随距离衍射衰减 ──
  pdl: {
    names: { BLU: 'AN/SEQ-4 "Torch"', RED: "烛光-2" },
    kind: "LASER", range: 0.08, dps: 4, track: 0.9, heatPerSec: 2, pdBonus: 1.5,
  },
  beam: {
    names: { BLU: "HELIOS-120", RED: "曦和-9" },
    kind: "LASER", range: 0.15, dps: 8, track: 0.4, heatPerSec: 6, precise: true, // 必中所瞄系统
  },
  heavybeam: {
    names: { BLU: '"Longwatch"', RED: "长庚-1" },
    kind: "LASER", range: 0.3, dps: 15, track: 0.1, heatPerSec: 12,
    maxCross: 0.5, // 打不了横越 >0.5×V_REF 的目标
  },
  // ── 制导武器：实体仿真，杀伤链可被拦截 ──
  // v0.0.3 §3.1：kick=离舰初速（不占 Δv）；ballisticKick=直射模式踢速（无中段修正）
  sasm: {
    names: { BLU: 'AGM-91 "Shrike"', RED: "雨燕-7" }, role: "轻型反舰",
    kind: "GUIDED", dvCells: 0.9, corrections: 3, dmg: 25, warhead: "BLAST", // §8.2：0.6/1 → 0.9/3 治修正饥饿
    proxRadius: 0.012, // §8.2 近炸破片云半径（轻爆破战斗部）
    kick: 0.055, ballisticKick: 0.09,
    seeker: 0.06, seekerClass: "SHIP", sig: 0.3, launchFlash: 2, tofMax: 400,
  },
  hasm: {
    names: { BLU: 'AGM-77 "Pike"', RED: "长缨-4" }, role: "重型反舰",
    kind: "GUIDED", dvCells: 1.5, corrections: 4, dmg: 45, warhead: "AP", // §8.2：1.2/2 → 1.5/4 治修正饥饿
    kick: 0.045, ballisticKick: 0.08,
    seeker: 0.08, seekerClass: "SHIP", sig: 0.4, launchFlash: 3, tofMax: 700,
  },
  torp: {
    names: { BLU: 'Mk.50 "Leviathan"', RED: "玄冥-2" }, role: "轨道鱼雷",
    kind: "GUIDED", dvCells: 3.0, corrections: Infinity, dmg: 80, warhead: "BLAST",
    proxRadius: 0.02, // §8.2 近炸破片云半径（重型爆破战斗部，大装药）
    kick: 0.015, ballisticKick: 0.04, // 鱼雷直射基本没意义，仅兜底
    seeker: 0.04, seekerClass: "SHIP", sig: 0.8, launchFlash: 4, tofMax: 2400,
  },
  interceptor: {
    names: { BLU: 'CIM-9 "Sentinel"', RED: "坚壁-5" }, role: "拦截弹",
    kind: "GUIDED", dvCells: 1.4, corrections: Infinity, datalink: true, // 全程修正，占母舰1通道；v0.0.3 §8.2：1.0→1.4 治 OVERSHOT 追不上
    kick: 0.06,
    warhead: "HIT_TO_KILL", killP: 0.7, dmg: 0,
    seeker: 0.35, seekerClass: "ORDNANCE", sig: 0.3, launchFlash: 2, tofMax: 180,
  },
};

// 出厂交战编制（规则 §7）：局内可用 PROFILE 指令覆盖
export const DEFAULT_PROFILES = {
  coilgun: { engageRange: [0.05, 0.12], target: "SHIP>STATION", aim: "AUTO" },
  gatling: { engageRange: [0.0, 0.06], target: "ORDNANCE>SHIP", aim: "AUTO" },
  pdl: { engageRange: [0.0, 0.08], target: "ORDNANCE>SHIP", aim: "AUTO" },
  beam: { engageRange: [0.0, 0.15], target: "SHIP>STATION", aim: "RADI" }, // 手术刀默认剥散热板
  heavybeam: { engageRange: [0.0, 0.3], target: "SHIP", aim: "WEPN" },
  sasm: { salvo: 4, interval: 8, launchRange: 0.5, autoRange: 0.35, fireMode: "ballistic", target: "SHIP>STATION", reserve: 0 }, // §3.3 直射中距离
  hasm: { salvo: 2, interval: 12, launchRange: 0.6, autoRange: 0.45, fireMode: "ballistic", target: "SHIP>STATION", reserve: 0 }, // §3.3 直射中距离
  torp: { salvo: 1, interval: 20, launchRange: 99, autoRange: 1.2, fireMode: "guided", salvoCooldown: 90, target: "STATION>SHIP", reserve: 0 }, // §3.3 制导远距
  interceptor: { salvo: 2, interval: 4, launchRange: 0.35, target: "ORDNANCE", reserve: 2 },
};

// ── 舰船级别（规则 §2）──
export const SHIP_CLASSES = {
  kestrel_dd: {
    cls: "DD", clsName: '红隼级舰队驱逐舰 / Kestrel-class DD', station: false,
    sysMax: 100, fuelCells: 8, channels: 4, // v0.0.3 §3：5→8 格
    irBase: 1.2, optical: 0.7, pingR: 1.5, rcs: 1.0, heatCap: 100, coolDeployed: 4, // §8.4 光学 0.4→0.7
    mounts: [
      { w: "coilgun", ammo: 40 }, { w: "gatling", ammo: 800 }, { w: "beam" }, { w: "pdl" },
    ],
    magazine: { interceptor: 48, sasm: 32, hasm: 8, torp: 4 }, // 96 单元大盾对标（规则 §2）
  },
  yunhan_ffg: {
    cls: "FFG", clsName: '云汉级护卫舰 / Yunhan-class FFG', station: false,
    sysMax: 100, fuelCells: 6, channels: 3, // v0.0.3 §3：4→6 格
    irBase: 1.0, optical: 0.6, pingR: 1.2, rcs: 0.9, heatCap: 100, coolDeployed: 4, // §8.4 光学 0.35→0.6
    mounts: [{ w: "coilgun", ammo: 30 }, { w: "gatling", ammo: 600 }, { w: "pdl" }],
    magazine: { interceptor: 24, sasm: 16, hasm: 4, torp: 4 }, // 48 单元护卫舰对标
  },
  tianmen_sta: {
    cls: "STA", clsName: '天门武装空间站 / Tianmen Station', station: true,
    sysMax: 200, fuelCells: 0, channels: 6,
    irBase: 2.0, optical: 0.9, pingR: 2.5, rcs: 1.5, heatCap: 200, coolDeployed: 8, // §8.4 光学 0.5→0.9
    mounts: [{ w: "heavybeam" }, { w: "gatling", ammo: Infinity }, { w: "gatling", ammo: Infinity }],
    magazine: { torp: 12, interceptor: 24 },
  },
};

// 命中权重（规则 §6）：RADI 权重随散热板状态变化
export const HIT_WEIGHTS = {
  STRUCT: 0.25, TANK: 0.2, RADI: 0.05, RADI_DEPLOYED: 0.2,
  SENS: 0.1, WEPN: 0.15, PROP: 0.15, CIC: 0.05,
};
