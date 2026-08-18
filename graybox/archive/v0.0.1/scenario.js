// graybox/scenario.js — 场景定义（战斗记录的初始态势部分）
import { World, C } from "./sim.js";
import { circularState, ellipseFromApsides } from "./physics.js";

const MU = C.MU;

// 场景：TERRA 低轨防区。BLU 守：空间站 KESTREL + 双驱 DESRON。RED 攻：昆仑/精卫 从高远点静默潜入。
// RED 近拱点压在轨道面交点线上（只有在交点处倾斜轨道才与赤道面同高）。
export function buildWorld(seed = 7) {
  const w = new World(seed);

  // BLU：空间站 LEO r=1.35，双驱高轨 r=2.6
  const sta = circularState(MU, 1.35, 0.0);
  w.addShip({ id: "STA", name: "KESTREL", side: "BLU", cls: "STA", station: true, r: sta.r, v: sta.v });
  const d1 = circularState(MU, 2.6, 0.8);
  w.addShip({ id: "DDG1", name: "ARCLIGHT", side: "BLU", cls: "DDG", r: d1.r, v: d1.v });
  const d2 = circularState(MU, 2.6, 3.3);
  w.addShip({ id: "DDG2", name: "BARROW", side: "BLU", cls: "DDG", r: d2.r, v: d2.v });

  // RED：昆仑 T=493s，近拱点在 π 交点，t≈246.5s 与空间站相遇
  const k = ellipseFromApsides(MU, 1.45, 6.45, Math.PI, 22, "apo");
  w.addShip({ id: "KUNLUN", name: "昆仑", side: "RED", cls: "CG", r: k.r, v: k.v });
  // 精卫 T=595s，近拱点在 0 交点，t≈297.5s 到达，第二轴
  const j = ellipseFromApsides(MU, 1.45, 7.5, 0, 22, "apo");
  w.addShip({ id: "JINGWEI", name: "精卫", side: "RED", cls: "DDG", r: j.r, v: j.v });

  return w;
}
