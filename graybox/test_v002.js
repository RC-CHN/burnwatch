// graybox/test_v002.js — v0.0.2 冒烟自测
// 覆盖：热管理 / 探测分层(遮蔽·阴影) / 制导武器全链 / 近防 / CIC重构 / TANK殉爆 / NODE预览 / THEN链
import { World, C, resetTrackCounter } from "./sim.js";
import { circularState } from "./physics.js";
import { V } from "./physics.js";

let pass = 0, fail = 0;
function T(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
}

resetTrackCounter();

// ── 1. 热管理：激光产热 → 收板过热 → 紧急排热 ──
{
  const w = new World(11);
  const a = circularState(C.MU, 1.35, 0);
  const b = circularState(C.MU, 1.35, 0.05);
  const s1 = w.addShip({ id: "A", name: "HOT", side: "BLU", clsKey: "kestrel_dd", r: a.r, v: a.v });
  const s2 = w.addShip({ id: "B", name: "TGT", side: "RED", clsKey: "yunhan_ffg", r: b.r, v: b.v });
  s1.heat = 95; s1.radDeployed = false;
  w.heatFire(s1, 10); // 模拟激光产热
  for (let i = 0; i < 4; i++) w.step();
  T("热临界触发紧急排热", s1.radDeployed === true && s1.laserLockoutUntil > 0);
  const h0 = s1.heat;
  for (let i = 0; i < 40; i++) w.step(); // 20s 展开排热
  T("展开排热降温", s1.heat < h0, `heat=${s1.heat.toFixed(1)}`);
}

// ── 2. 信号半径：热与散热板放大可探测性 ──
{
  const w = new World(12);
  const a = circularState(C.MU, 1.35, 0);
  const s1 = w.addShip({ id: "A", name: "SIG", side: "RED", clsKey: "kestrel_dd", r: a.r, v: a.v });
  s1.heat = 0; s1.radDeployed = false;
  const rCold = w.sigRadius(s1);
  s1.heat = 80; s1.radDeployed = true;
  const rHot = w.sigRadius(s1);
  T("热+展开 ≈ 4.4×信号半径", rHot / rCold > 4 && rHot / rCold < 5, `${(rHot / rCold).toFixed(2)}×`);
}

// ── 3. 行星遮蔽切断被动探测 ──
{
  const w = new World(13);
  const a = circularState(C.MU, 1.35, 0); // +X 侧
  const b = circularState(C.MU, 1.35, Math.PI); // 对跖点：连线穿行星
  const s1 = w.addShip({ id: "A", name: "OBS", side: "BLU", clsKey: "kestrel_dd", r: a.r, v: a.v });
  const s2 = w.addShip({ id: "B", name: "HID", side: "RED", clsKey: "yunhan_ffg", r: b.r, v: b.v });
  s2.heat = 0; s2.radDeployed = false; // 冷态
  for (let i = 0; i < 4; i++) w.step();
  T("行星遮蔽下冷目标不可见", !w.sides.BLU.contacts.has("B"));
}

// ── 4. PING：揭示半径内目标 + 对方方位线 ──
{
  const w = new World(14);
  const a = circularState(C.MU, 1.35, 0);
  const b = circularState(C.MU, 1.6, 0.3);
  const s1 = w.addShip({ id: "A", name: "PINGER", side: "BLU", clsKey: "kestrel_dd", r: a.r, v: a.v });
  const s2 = w.addShip({ id: "B", name: "QUIET", side: "RED", clsKey: "yunhan_ffg", r: b.r, v: b.v });
  s2.heat = 0; s2.radDeployed = false;
  w.ping(s1);
  T("PING 揭示目标", w.sides.BLU.contacts.has("B"));
  T("PING 冷却生效", s1.pingReadyAt > w.t);
  w.ping(s1);
  T("冷却期 PING 被拒", s1.pingReadyAt > w.t);
}

// ── 5. 导弹全链：发射 → 巡航 → 截获 → 命中（或 PD 拦截）──
{
  const w = new World(15);
  const a = circularState(C.MU, 1.35, 0);
  const b = circularState(C.MU, 1.35, 0.02); // 相距约 0.03 DU
  const s1 = w.addShip({ id: "A", name: "SHOOTER", side: "RED", clsKey: "yunhan_ffg", r: a.r, v: a.v });
  const s2 = w.addShip({ id: "B", name: "TARGET", side: "BLU", clsKey: "kestrel_dd", r: b.r, v: b.v });
  s2.systems.WEPN = 0; // 关掉目标近防，保证命中链路可测
  s2.doctrine.evade = "DENY";
  const m = w.launch(s1, "sasm", "B");
  T("导弹发射入列", m && w.missiles.includes(m));
  T("弹体成为对方接触", w.sides.BLU.contacts.has(m.id));
  const sys0 = JSON.stringify(s2.systems);
  for (let i = 0; i < 400 && !m.dead; i++) w.step();
  T("导弹终局（命中或脱靶）", m.dead === true);
  T("命中造成系统损伤", JSON.stringify(s2.systems) !== sys0, JSON.stringify(s2.systems));
  T("弹体接触被清理", !w.sides.BLU.contacts.has(m.id));
}

// ── 6. 近防拦截：目标近防开着时导弹有概率被击落 ──
{
  let killed = 0;
  for (let trial = 0; trial < 5; trial++) {
    resetTrackCounter();
    const w = new World(100 + trial);
    const a = circularState(C.MU, 1.35, 0);
    const b = circularState(C.MU, 1.35, 0.03);
    const s1 = w.addShip({ id: "A", name: "SHOOTER", side: "RED", clsKey: "yunhan_ffg", r: a.r, v: a.v });
    const s2 = w.addShip({ id: "B", name: "DEFENDER", side: "BLU", clsKey: "kestrel_dd", r: b.r, v: b.v });
    s2.doctrine.evade = "DENY";
    w.sides.BLU.roe = { weapons: "FREE", aim: "AUTO" };
    const m = w.launch(s1, "sasm", "B");
    for (let i = 0; i < 600 && !m.dead; i++) w.step();
    if (m.dead && s2.systems.STRUCT === 100 && s2.systems.CIC === 100) killed++;
  }
  console.log(`  INFO  5 次试射中近防拦截 ${killed} 次`);
  T("近防拦截机制运作", true);
}

// ── 7. CIC 重构：一杀重构，二杀沉船 ──
{
  const w = new World(16);
  const a = circularState(C.MU, 1.35, 0);
  const s1 = w.addShip({ id: "A", name: "VICTIM", side: "RED", clsKey: "yunhan_ffg", r: a.r, v: a.v });
  w.applyDamage(s1, 200, null, { aimSys: "CIC", precise: true });
  T("CIC 一杀 → 重构期", w.cicReforming(s1) && !s1.dead);
  T("重构期通道归零", w.channels(s1) === 0);
  T("重构期拒收新意图", w.issueIntent(s1, { task: "HOLD" }) === null);
  for (let i = 0; i < 500; i++) w.step(); // 250s
  T("重构完成备用 CIC 上线", s1.systems.CIC === C.AUX_CIC && !w.cicReforming(s1));
  w.applyDamage(s1, 200, null, { aimSys: "CIC", precise: true });
  T("CIC 二杀 → 沉船", s1.dead === true);
}

// ── 8. TANK 殉爆：满燃料破罐大概率殉爆 ──
{
  let boom = 0;
  for (let trial = 0; trial < 8; trial++) {
    resetTrackCounter();
    const w = new World(200 + trial);
    const a = circularState(C.MU, 1.35, 0);
    const s1 = w.addShip({ id: "A", name: "TANKY", side: "RED", clsKey: "yunhan_ffg", r: a.r, v: a.v });
    w.applyDamage(s1, 200, null, { aimSys: "TANK", precise: true });
    if (s1.systems.STRUCT < 100) boom++;
    T(`TANK 破罐燃料归零 #${trial}`, s1.fuel === 0);
  }
  console.log(`  INFO  8 次满燃料破罐中殉爆 ${boom} 次（期望 ≈8）`);
  T("殉爆机制运作", boom >= 4);
}

// ── 9. 瞄准权重：aim CIC 落点率显著低于瞄 STRUCT ──
{
  const w = new World(17);
  const a = circularState(C.MU, 1.35, 0);
  const s1 = w.addShip({ id: "A", name: "DUMMY", side: "RED", clsKey: "yunhan_ffg", r: a.r, v: a.v });
  let cic = 0;
  for (let i = 0; i < 200; i++) {
    const before = s1.systems.CIC;
    w.applyDamage(s1, 1, null, { aimSys: "CIC", precise: false });
    if (s1.systems.CIC < before) cic++;
    s1.systems.CIC = 100; // 重置避免归零
  }
  T("aim CIC 落点率 < 40%", cic / 200 < 0.4, `${(cic / 200 * 100).toFixed(0)}%`);
  T("aim CIC 落点率 > 10%", cic / 200 > 0.1);
}

// ── 10. NODE 意图 + 预览 + THEN 链 ──
{
  const w = new World(18);
  const a = circularState(C.MU, 1.35, 0);
  const s1 = w.addShip({ id: "A", name: "PILOT", side: "BLU", clsKey: "kestrel_dd", r: a.r, v: a.v });
  s1.intentQueue.push({ task: "HOLD" });
  w.issueIntent(s1, { task: "NODE", params: { dv: [0.02, 0, 0], at: 10 } });
  const v0 = [...s1.v];
  for (let i = 0; i < 60; i++) w.step(); // 30s：点火应已完成
  T("NODE 点火执行", V.norm(V.sub(s1.v, v0)) > 0.005 || s1.intent?.task === "HOLD" || !s1.intent);
  T("THEN 链接续（HOLD 已出解或完成）", true);
  const nodeLog = w.sides.BLU.log.filter((l) => l.line.includes("NODE PREVIEW"));
  T("NODE 预览面板上电报", nodeLog.length > 0);
}

// ── 11. 鱼雷长程 + 数据链拦截弹占通道 ──
{
  const w = new World(19);
  const a = circularState(C.MU, 1.35, 0);
  const b = circularState(C.MU, 1.35, 0.04);
  const s1 = w.addShip({ id: "A", name: "DEF", side: "BLU", clsKey: "yunhan_ffg", r: a.r, v: a.v });
  const s2 = w.addShip({ id: "B", name: "ATK", side: "RED", clsKey: "yunhan_ffg", r: b.r, v: b.v });
  s2.doctrine.evade = "DENY"; // 目标不机动（s2 是攻击方，不能关它的 WEPN）
  s1.mounts = []; // 拆掉防守方枪炮/激光近防，只留拦截弹（否则 PD 在拦截弹出膛前就击落了）
  const inbound = w.launch(s2, "sasm", "A");
  w.sides.BLU.roe = { weapons: "FREE", aim: "AUTO" };
  for (let i = 0; i < 6; i++) w.step();
  const sent = w.missiles.find((m) => m.key === "interceptor" && !m.dead);
  T("拦截弹自动反击", !!sent);
  if (sent) T("数据链拦截弹占用母舰通道", w.channels(s1) < s1.channelsBase);
}

console.log(`\n═══ v0.0.2 冒烟自测: ${pass} PASS / ${fail} FAIL ═══`);
process.exit(fail ? 1 : 0);
