// graybox/test_physics.js — 物理层自测
import { V, keplerProp, lambert, elements, circularState } from "./physics.js";

const mu = 0.01;
let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}  ${detail}`); }
};

// 1. 圆轨道外推一整圈回到原点
{
  const { r, v } = circularState(mu, 1.35, 0);
  const el = elements(r, v, mu);
  const p = keplerProp(r, v, mu, el.period);
  check("圆轨道一圈闭合", V.norm(V.sub(p.r, r)) < 1e-6, `err=${V.norm(V.sub(p.r, r))}`);
  console.log(`   LEO r=1.35 周期=${el.period.toFixed(1)}s  v=${V.norm(v).toFixed(4)}`);
}

// 2. 椭圆轨道外推守恒（能量/角动量）
{
  const { r, v } = circularState(mu, 1.35, 0);
  const kick = V.add(v, [0.01, 0.005, 0.003]);
  const el0 = elements(r, kick, mu);
  const p = keplerProp(r, kick, mu, 137.3);
  const el1 = elements(p.r, p.v, mu);
  check("椭圆外推能量守恒", Math.abs(el0.a - el1.a) / Math.abs(el0.a) < 1e-8);
  check("椭圆外推偏心率守恒", Math.abs(el0.e - el1.e) < 1e-8);
}

// 3. Lambert：LEO→高轨 Hohmann 转移的 dv 应与解析解吻合
{
  const r1 = 1.35, r2 = 2.6;
  const aT = (r1 + r2) / 2;
  const tofH = Math.PI * Math.sqrt(aT ** 3 / mu);
  const s1 = circularState(mu, r1, 0);
  // 目标点：半圈后的对面
  const s2 = circularState(mu, r2, Math.PI);
  const sol = lambert(mu, s1.r, s2.r, tofH);
  const dv1 = V.norm(V.sub(sol.v1, s1.v));
  const dv2 = V.norm(V.sub(s2.v, sol.v2));
  // 解析 Hohmann dv
  const dv1a = Math.sqrt(mu * (2 / r1 - 1 / aT)) - Math.sqrt(mu / r1);
  const dv2a = Math.sqrt(mu / r2) - Math.sqrt(mu * (2 / r2 - 1 / aT));
  check("Lambert Hohmann dv1", Math.abs(dv1 - dv1a) < 1e-9, `${dv1} vs ${dv1a}`);
  check("Lambert Hohmann dv2", Math.abs(dv2 - dv2a) < 1e-9, `${dv2} vs ${dv2a}`);
  console.log(`   Hohmann 1.35→2.6: tof=${tofH.toFixed(1)}s dv=${((dv1 + dv2) / 0.05).toFixed(2)}格`);
}

// 4. Lambert 求得的轨道确实经过目标点
{
  const s1 = circularState(mu, 1.35, 0.3);
  const s2 = circularState(mu, 2.6, 2.0);
  const tof = 150;
  const sol = lambert(mu, s1.r, s2.r, tof);
  const p = keplerProp(s1.r, sol.v1, mu, tof);
  check("Lambert 轨道命中目标", V.norm(V.sub(p.r, s2.r)) < 1e-6, `err=${V.norm(V.sub(p.r, s2.r))}`);
}

// 5. 变轨面成本标定（30° @LEO）
{
  const { r, v } = circularState(mu, 1.35, 0);
  const dv = 2 * V.norm(v) * Math.sin((30 * Math.PI) / 360);
  console.log(`   参考: 30° 变轨面 @LEO = ${(dv / 0.05).toFixed(2)}格  (全预算5格)`);
  check("变轨面显著贵", dv / 0.05 > 0.8);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
