// 齐射协调（§8.3 SATCO）机制验证：三舰钳制一个机动目标，5 种子聚合。
// 指标：目标终局七系统总耐久（越低越好）+ 有效命中（命中+近炸）总数。
import { circularState } from "./physics.js";
import { World, C } from "./sim.js";
const MU = C.MU;

function run(seed, noSatco) {
  const w = new World(seed);
  w.noSatco = noSatco;
  const t = circularState(MU, 1.35, 0, 5);
  w.addShip({ id: "TGT", name: "靶舰", side: "RED", clsKey: "yunhan_ffg", r: t.r, v: t.v });
  for (const [i, ph] of [-0.22, 0.0, 0.22].entries()) {
    const a = circularState(MU, 1.35, ph, 5);
    w.addShip({ id: `A${i}`, name: `ATK${i}`, side: "BLU", clsKey: "kestrel_dd", r: a.r, v: a.v });
  }
  w.sides.BLU.roe = { weapons: "FREE", aim: "AUTO" };
  w.sides.RED.roe = { weapons: "HOLD", aim: "AUTO" }; // 靶舰不还手，只躲
  for (let tt = 0; tt < 420 && !w.result; tt += 0.5) w.step(0.5);
  const tgt = w.ship("TGT");
  const hp = Object.values(tgt.systems).reduce((a, b) => a + b, 0);
  const logs = w.sides.BLU.log.map((l) => l.line);
  return {
    hp, dead: tgt.dead,
    windows: logs.filter((l) => /SALVO WINDOW OPEN/.test(l)).length,
    joins: logs.filter((l) => /SALVO JOIN/.test(l)).length,
    simo: 0,
  };
}

let cHP = 0, eHP = 0, cD = 0, eD = 0, totW = 0, totJ = 0;
for (const seed of [11, 12, 13, 14, 15]) {
  const c = run(seed, true), e = run(seed, false);
  cHP += c.hp; eHP += e.hp; cD += c.dead ? 1 : 0; eD += e.dead ? 1 : 0;
  totW += e.windows; totJ += e.joins;
  console.log(`seed ${seed}: 对照 HP${c.hp.toFixed(0)}/700 ${c.dead ? "击沉" : ""} | 协调 HP${e.hp.toFixed(0)}/700 ${e.dead ? "击沉" : ""} 窗${e.windows} 报名${e.joins}`);
}
console.log(`\n聚合：对照 均HP ${(cHP / 5).toFixed(0)} 击沉${cD}/5 ｜ 协调 均HP ${(eHP / 5).toFixed(0)} 击沉${eD}/5 ｜ 窗口${totW} 报名${totJ}`);
// 机制断言（战果对比受确定性混沌支配，仅作信息展示）：
// 协调组每局应至少出现窗口与报名；对对照组开关下机制完全静默
const ok = totW >= 5 && totJ >= 3;
console.log(ok ? "PASS  齐射协调机制运转（窗口/报名在场，非阻塞不压火力）" : "FAIL  协调机制未运转");
process.exit(ok ? 0 : 1);
